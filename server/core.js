'use strict';

// Apercus Gateway 的 ST 服务端插件核心：与 Express/SillyTavern 无关的纯处理层。
// 路由只在 index.js 中接线到 ST；本文件只依赖 Node 原生能力（fetch/Buffer），
// 所有外部依赖（绑定读取器、fetch、超时、体积上限）由 createCore 注入，
// 测试可直接以假实现驱动，不接触真实 ST 或网关。
//
// 固定目标（已按网关仓库 docs 核实）：
//   - docs/deploy-runbook.md:341-352：门户 Origin = https://gateway.apercus.ai，
//     数据面 Origin = https://api.apercus.ai（数据面白名单 data_plane_hosts）。
//   - 查询面（v1.35）：/api/plugin/me、/me/keys、/me/key、/me/models、/me/balance
//     全部在门户目标 https://gateway.apercus.ai，Bearer 插件登录凭据，不用于 /v1 数据面。
//   - GET /catalog/models 与 GET /api/user/balance 旧直连已删除（B3 改走查询面）。
//   - POST /plan（B2 防截断分节）转发到数据面 /v1/chat/completions（v1.32 冻结面）。
//   - POST /memory/chat（记忆后台请求）同样转发到数据面 /v1/chat/completions。
//   - POST /memory/count（预检计数）转发到数据面的 /v1/chat/completions/count
//     （网关契约 data-8：v2.05 新增，v2.06 / v2.07 修订）。插件只取自己要的字段；
//     上游侧的任何失败都按「拿不到数」回答，不假装数到了。
//   - docs/api/api.md connect §0（v1.35 草稿）：/api/connect/* 与 /api/plugin/* 在
//     门户目标 https://gateway.apercus.ai。
// 因此规划走数据面常量、连接/查询面走门户常量；全部为编译期常量，
// 不接受请求方传入的 URL/Origin，也不读取请求头里的任何目标覆盖。

const crypto = require('node:crypto');
const { createGatewayClient } = require('./gateway-client');
const {
    BINDING_NAMESPACE, normalizeCustomKeys, isValidBindingKey, isValidAttemptId,
} = require('./binding-store');
const {
    createChatMetadataStore,
    isCanonicalIdentifier,
    containsForbiddenProtoKey,
    validateMetadataDirectories,
} = require('./chat-metadata-store');
const {
    RELAY_ORIGIN,
    VERIFIED_FACES,
    RESPONSES_MOUNTED,
    computeUsableFaces,
    isKnownRelayBaseUrl,
    relayTargetUrls,
    settingsPreconditionsOk,
} = require('./relay-config');

const PORTAL_ORIGIN = 'https://gateway.apercus.ai';
const DATA_ORIGIN = 'https://api.apercus.ai';
// Custom 源应指向的数据面基址（与 UI 写入的 custom_url 同值）。
const GATEWAY_CUSTOM_BASE_URL = `${DATA_ORIGIN}/v1`;
// v3 连接记录命名空间（信封 {"version":1,"login_credential","key","username"}）。
const BINDING_SECRET_KEY = BINDING_NAMESPACE;

const PLAN_CHAT_COMPLETIONS_PATH = '/v1/chat/completions';
const PLAN_TEMPERATURE = 0.2;
// B2 规划调用的输出预算。推理型模型（如 deepseek-v4.1-flash）会先把预算耗在
// reasoning 上：实网探针 max_tokens=600 时 sections 调用返回 choices=[]（全部
// 预算记为 reasoning_tokens），2048 才能拿到 JSON。留足余量取 4096；4096 只是
// 输出上限，实际计费以网关口径为准。
const PLAN_MAX_TOKENS = 4096;
const PLAN_MODEL_MAX = 512;
const PLAN_PROMPT_MAX = 32768;
// /plan 请求体专用上限（64KiB）：插件提示词上限 32768 字符、JSON 转义后
// ≤60KiB，另加 model（≤512）与请求体 JSON 外壳仍留余量；上游响应体仍走
// maxBytes（默认 512KiB）。
const PLAN_MAX_BYTES = 64 * 1024;
const APPLY_MODEL_BODY_MAX = 16 * 1024;
// 记忆后台请求：/memory/chat 为 {model, messages, task?, response_format?}，
// /memory/count 为完整请求视图 {model, messages, tools?, tool_choice?, response_format?}。
// 内容上限按契约放宽到单条 1,000,000 字符、合计 2,000,000 字符；CJK 按 UTF-8
// 约 3 字节/字符，体上限取 4 MiB（body 上限先于字段校验）。
const MEMORY_COUNT_PATH = '/v1/chat/completions/count';
const MEMORY_TEMPERATURE = 0.2;
// 输出上限等于记忆模块的输出预留：state/summary 2048，profile 16384
// （画像输出预留覆盖 ≤12000 字的新画像文本）；预算判断据此成立，请求方不能改。
const MEMORY_MAX_TOKENS = 2048;
const MEMORY_PROFILE_MAX_TOKENS = 16384;
const MEMORY_MODEL_MAX = 512;
const MEMORY_MESSAGES_MAX = 64;
const MEMORY_CONTENT_MAX = 1000000;
const MEMORY_CONTENT_TOTAL_MAX = 2000000;
const MEMORY_MAX_BYTES = 4 * 1024 * 1024;
const MEMORY_METADATA_MAX_BYTES = 4 * 1024 * 1024;
const MEMORY_TOOL_CALLS_MAX = 16;
const MEMORY_TOOL_CALL_ID_MAX = 128;
const MEMORY_TOOL_CALL_NAME_MAX = 128;
const MEMORY_TOOL_CALL_ARGUMENTS_MAX = 131072;
const MEMORY_TOOLS_MAX = 8;
const MEMORY_TOOL_MAX_CHARS = 32768;
const MEMORY_TOOL_CHOICE_NAME_MAX = 128;
const MEMORY_RESPONSE_FORMAT_MAX = 65536;
const MEMORY_CHAT_TASKS = Object.freeze(['state', 'summary', 'profile']);

const DEFAULT_CONNECT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_PLAN_RATE_LIMIT_PER_MINUTE = 6;
const DEFAULT_MEMORY_CHAT_RATE_LIMIT_PER_MINUTE = 30;
const DEFAULT_MEMORY_COUNT_RATE_LIMIT_PER_MINUTE = 30;
const DEFAULT_MEMORY_METADATA_RATE_LIMIT_PER_MINUTE = 60;
const DEFAULT_APPLY_MODEL_RATE_LIMIT_PER_MINUTE = 10;
const DEFAULT_QUERY_RATE_LIMIT_PER_MINUTE = 60;
const DEFAULT_RELEASE_RATE_LIMIT_PER_MINUTE = 30;
const RATE_WINDOW_MS = 60 * 1000;
// 机会式登录探活：/status 在授权态且距上次成功探活超过 1 小时时，
// 异步 fetchMeKey（不阻塞响应）；key 与信封不同则刷新信封（F9），
// 401 → 按查询面失效清理，其他失败忽略。
const DEFAULT_LOGIN_PROBE_INTERVAL_MS = 60 * 60 * 1000;
// F5：approved 写库失败的重试上限（含首次失败）。第 4 次失败清会话并标记连接
// 失效；前 3 次仍回 pending 并附重试态。
const APPROVED_WRITE_MAX_ATTEMPTS = 4;
// F1：默认只允许 loopback 字面量 Host（去端口/小写/去 IPv6 括号后精确匹配）。
// 反代/自定义域名部署必须经 createCore deps 的 allowedHosts 扩充（server/index.js
// 从 APERCUS_ALLOWED_HOSTS 逗号分隔注入）；插件这一层是默认 deny-by-host 的兜底，
// ST 的 hostWhitelist 仍建议同时开启。
const DEFAULT_ALLOWED_HOSTS = Object.freeze(['localhost', '127.0.0.1', '::1']);
// 契约固定轮询节奏 ≥5 秒（非协商，不进响应体）；实际取 5.5 秒——恰踩网关 5 秒
// 硬闸下限会在网络抖动下偶发 429（连接期显示「暂不可用」后自恢复）。连接请求 TTL 15 分钟。
const CONNECT_POLL_INTERVAL_MS = 5500;
const CONNECT_TTL_MS = 15 * 60 * 1000;
// prepare-only pending 的 stale 判定窗口：同进程内刚 prepare 的 pending 可能
// 正在等浏览器保存 settings 后调用 /relay-sync，窗口内不得被另一标签的
// /apply-model 当作 stale 清掉；进程重启后内存表为空，可直接恢复。
const RELAY_STALE_PREPARE_MS = 60 * 1000;
const RELEASE_CUSTOM_KEY_BODY_MAX = 1024;
const RELAY_SYNC_BODY_MAX = 1024;

const MESSAGE_STATUS = '网关 Pass 账户绑定尚未开放：网关授权与交付契约未完成，登录暂不可用。';
const MESSAGE_PENDING = '等待网关网页授权完成。';
const MESSAGE_AUTHORIZED = '已授权（已授权不等于已连接）。';
const MESSAGE_FORBIDDEN = '未登录或会话无效。';
const MESSAGE_ORIGIN = '跨源写请求被拒绝。';
const MESSAGE_NOT_CONNECTED = '尚未完成 Apercus 网关账户绑定。';
const MESSAGE_LOGIN_INVALID = '登录已失效或已撤销，请重新连接 Apercus 网关。';
const MESSAGE_INVALID_REQUEST = '请求体仅接受 model 与 prompt 两个非空字符串字段。';
const MESSAGE_APPLY_MODEL_INVALID = '请求体仅接受 model 非空字符串与 switchSource 布尔值。';
const MESSAGE_MEMORY_COUNT_INVALID = '请求体仅接受 model、messages、tools、tool_choice、response_format；messages 每项只含 role、content，assistant 可带 tool_calls，tool 可带 tool_call_id。';
const MESSAGE_MEMORY_CHAT_INVALID = '请求体仅接受 model、messages、task、response_format；messages 每项只含 role 与 content。';
const MESSAGE_MEMORY_METADATA_INVALID = '请求体仅接受 target、expectedIntegrity、initialize、patch 四个字段，且字段与目标标识须合法。';
const MESSAGE_CHAT_NOT_FOUND = '目标聊天不存在。';
const MESSAGE_METADATA_CONFLICT = '聊天记忆 metadata 与磁盘不一致，本次写入未应用。';
const MESSAGE_METADATA_WRITE_FAILED = '聊天记忆 metadata 写入失败，原文件已保留。';
const MESSAGE_UPSTREAM = '网关暂时不可用，请稍后重试。';
const MESSAGE_BINDING_INVALIDATED = '绑定凭据失效（key 已重置或登录已撤销），请重新连接网关。';
const MESSAGE_RATE_LIMITED = '请求过于频繁，请稍后重试。';
const MESSAGE_INVALID = '网关返回了无法识别的响应。';
const MESSAGE_INTERNAL = '网关插件内部错误。';
const MESSAGE_CUSTOM_WRITE_FAILED = '网关 key 未能写入酒馆 Custom 源，模型接入未应用。';
// 安全前置：ST 的 Custom provider 按请求体里的 custom_url 带 api_key_custom
// 出站，写入前必须确认用户当前设置指向网关基址（详见 applyModelHandler）。
const MESSAGE_CUSTOM_TARGET_NOT_GATEWAY = '酒馆 Custom URL 当前未指向网关基址（https://api.apercus.ai/v1），已拒绝写入网关 key；请先把 Custom URL 设回网关基址再试。';
const MESSAGE_CUSTOM_SETTINGS_CHANGED = '酒馆 Custom 设置已被其他页面修改，本次模型接入未应用。';
const MESSAGE_ATTEMPT_RELEASED = '本次模型接入已取消或已过期，请重新发起接入。';
const MESSAGE_CUSTOM_WRITE_PARTIAL = '网关 key 的 Custom 源写入未完成，结果不确定；请重试，或退出登录清理后再试。';
const MESSAGE_LOGOUT_LOCAL_CLEAR_FAILED = '退出登录时本地凭据清理失败；请重试，或到门户“退出所有酒馆插件”兜底。';
const MESSAGE_HOST_NOT_ALLOWED = '请求 Host 不在允许列表。';
const MESSAGE_BINDING_CONFLICT = '登录状态已变更，本次操作已取消，请重试。';
const MESSAGE_RELAY_UNAVAILABLE = '本地中继不可用（固定端口未绑定或被占用），已拒绝非 chat 协议面操作。';
const MESSAGE_RELAY_PRECONDITION = '当前 ST Custom 配置或模型状态不满足非 chat 中继接入前置条件。';
const MESSAGE_RELAY_SYNC_FAILED = '中继凭据同步失败，结果不确定；请重试或退出登录清理。';
const DEFAULT_RELAY_SYNC_RATE_LIMIT_PER_MINUTE = 30;
// 账户摘要面的两条降级文案：403 是账号关系不可用（通行证没有该用户的绑定），
// 503 是额度服务暂不可用。分开是给用户看的，不给调用方当账号状态预言机用。
const MESSAGE_QUOTA_RELATION = '通行证账户关系不可用：请确认已在门户完成账户绑定，或联系管理员。';
const MESSAGE_QUOTA_UNAVAILABLE = '额度服务暂不可用，请稍后重试或到门户查看。';
// 摘要取回后绑定已变（重绑/清理/代际缺失）：不渲染他人数据，也不冒充登录失效。
const MESSAGE_BINDING_CHANGED = '登录状态已变更，本次摘要结果已丢弃。';
// logout 进行中：这不是登录失效（登录此刻仍然有效，只是正在退出），必须与
// 401/登录失效区分——UI 见到「登录已失效」会走清理与重新拉取路径，恰好会
// 在退出过程中再发起一批查询。
const MESSAGE_LOGOUT_IN_FLIGHT = '正在退出登录，请稍候。';

const CONNECT_INVALID_REASON = 'connect_request_invalid';
const LOGIN_INVALID_REASON = 'login_invalidated';
// 暂态：登录确认失效、但本地收尾（清信封 / 清 Custom）还没落定。它的语义与
// login_invalidated 相反——**不是终态**：清理可能马上成功，之后这条绑定就
// 彻底消失，不该按「已失效」去动用户的设置。给独立 reason 是为了让 UI 分清
// 「已知坏了」与「正在收尾」：按 login_invalidated 回，UI 会立即强清用户自配
// 的第三方 Custom URL/模型（不可逆的用户设置损失），也会过早放出退出重试。
const LOGIN_INVALID_PENDING_REASON = 'login_invalid_pending';
const AUTHORIZATION_WRITE_FAILED_REASON = 'authorization_write_failed';

// 单次结算调用内最多接力几轮。每轮失败都会把延迟失效放回，读盘持续失败时
// 若不封顶，两笔并发请求会互相接手对方的轮次，谁都返回不了。
const SETTLE_MAX_ATTEMPTS = 4;

// GET /status v3：state 四态（not_connected / pending / authorized / invalid）。
// connected 恒 false（现有约定：插件从不代替酒馆报告连接）；st_connection 独立
// 表示酒馆侧连接，服务端固定 unknown——酒馆连接态由 UI 读取 ST 自身状态
// （ctx.onlineStatus 可用时显示 connected/disconnected，否则 unknown），插件
// 不另设判定，也不接收 UI 上报改变它。F4：只有登录失效（login_invalidated：
// logout 本地清理失败 / 查询面 401 清理失败）才让 /status 报 invalid；连接请求
// 失效（poll 404/取消/过期/授权写库重试耗尽）只影响 /connect/status 与连接
// 面板，已有有效信封时 /status 仍按 authorized 回答（失效标记不得压过信封）。
// I9：legacy code/message 按 state 输出（UI 可继续忽略），authorized 时不再
// 与 state 自相矛盾地报 pass_binding_unavailable。
const STATUS_CODE_PASS_UNAVAILABLE = 'pass_binding_unavailable';
const STATUS_CODE_CONNECT_PENDING = 'connect_pending';
const STATUS_CODE_AUTHORIZED = 'authorized';
const STATUS_CODE_LOGIN_INVALID = 'login_invalidated';

function statusCodeFor(state) {
    switch (state) {
        case 'pending': return { code: STATUS_CODE_CONNECT_PENDING, message: MESSAGE_PENDING };
        case 'authorized': return { code: STATUS_CODE_AUTHORIZED, message: MESSAGE_AUTHORIZED };
        case 'invalid': return { code: STATUS_CODE_LOGIN_INVALID, message: MESSAGE_LOGIN_INVALID };
        default: return { code: STATUS_CODE_PASS_UNAVAILABLE, message: MESSAGE_STATUS };
    }
}

function buildStatusBody(record, hasSession, invalid, invalidReason, loginLocalCleared, loginCustomCleared) {
    let state;
    let reason = null;
    let username = null;
    if (invalid) {
        state = 'invalid';
        // 空 reason 一律按暂态回：这个函数的调用方只有 /status，而它传空
        // reason 的唯一场景就是「已知失效、收尾未完成」。默认填成
        // login_invalidated 会让一次正在成功收尾的 401 变成终态语义——UI 据
        // 此强清用户自配的第三方 Custom URL/模型，损失不可逆。
        reason = typeof invalidReason === 'string' && invalidReason.length > 0
            ? invalidReason
            : LOGIN_INVALID_PENDING_REASON;
    } else if (record) {
        state = 'authorized';
        username = typeof record.username === 'string' && record.username.length > 0
            ? record.username
            : null;
    } else if (hasSession) {
        state = 'pending';
    } else {
        state = 'not_connected';
    }
    const { code, message } = statusCodeFor(state);
    const body = {
        authAvailable: false,
        connected: false,
        code,
        message,
        protocols: {
            chat: false,
            anthropic: false,
            responses: false,
        },
        state,
        // W1：独立于 state 表示“仍有存活连接请求”。已授权时重新发起连接
        // （换账号/续期）state 仍是 authorized，UI 刷新后靠本字段恢复轮询，
        // 否则 approved 交付永远没人领取。
        connect_pending: hasSession === true,
        st_connection: { state: 'unknown' },
    };
    if (reason !== null) body.reason = reason;
    if (state === 'invalid' && reason === LOGIN_INVALID_REASON) {
        // W10：分别说明信封与 Custom 清理是否完整成功。UI 只在 Custom
        // 清理确认成功（或 URL 仍为网关）时清空/恢复 Custom 设置。
        body.local_cleared = loginLocalCleared === true;
        body.custom_cleared = loginCustomCleared === true;
    }
    if (username !== null) body.username = username;
    // 账号代际：只在 authorized 且已铸过时透出。空串不外发——UI 用「非空」
    // 做渲染前提，发空串会让它以为拿到了一个可比对的值。
    if (state === 'authorized' && record
        && typeof record.authGeneration === 'string' && record.authGeneration !== '') {
        body.auth_generation = record.authGeneration;
    }
    return body;
}

function relayStatusRecordToken(record) {
    if (!record) return '';
    return JSON.stringify([
        record.loginCredential,
        record.key,
        record.username,
        record.authGeneration,
        record.attemptId,
        record.relayOwnership,
    ]);
}

class GatewayError extends Error {
    constructor(status, code, message, extra) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra && typeof extra === 'object' ? { ...extra } : null;
    }
}

function forbidden() { return new GatewayError(403, 'forbidden', MESSAGE_FORBIDDEN); }
function unauthorized() { return new GatewayError(401, 'unauthorized', MESSAGE_FORBIDDEN); }
function originForbidden() { return new GatewayError(403, 'origin_forbidden', MESSAGE_ORIGIN); }
function hostNotAllowed() { return new GatewayError(403, 'host_not_allowed', MESSAGE_HOST_NOT_ALLOWED); }
function bindingConflict(extra) { return new GatewayError(409, 'not_connected', MESSAGE_BINDING_CONFLICT, extra); }
function invalidRequest() { return new GatewayError(422, 'invalid_request', MESSAGE_INVALID_REQUEST); }
function invalidApplyModelRequest() { return new GatewayError(422, 'invalid_request', MESSAGE_APPLY_MODEL_INVALID); }
function invalidMemoryCountRequest() { return new GatewayError(422, 'invalid_request', MESSAGE_MEMORY_COUNT_INVALID); }
function invalidMemoryChatRequest() { return new GatewayError(422, 'invalid_request', MESSAGE_MEMORY_CHAT_INVALID); }
function invalidMemoryMetadataRequest() { return new GatewayError(422, 'invalid_request', MESSAGE_MEMORY_METADATA_INVALID); }
function chatNotFound() { return new GatewayError(404, 'chat_not_found', MESSAGE_CHAT_NOT_FOUND); }
function metadataConflict() { return new GatewayError(409, 'metadata_conflict', MESSAGE_METADATA_CONFLICT); }
function metadataWriteFailed() { return new GatewayError(500, 'metadata_write_failed', MESSAGE_METADATA_WRITE_FAILED); }
function notConnected() { return new GatewayError(409, 'not_connected', MESSAGE_NOT_CONNECTED); }
function loginInvalid() { return new GatewayError(409, 'not_connected', MESSAGE_LOGIN_INVALID); }
function upstreamUnavailable() { return new GatewayError(502, 'upstream_unavailable', MESSAGE_UPSTREAM); }
function bindingInvalidated() { return new GatewayError(502, 'binding_invalidated', MESSAGE_BINDING_INVALIDATED); }
function invalidResponse() { return new GatewayError(502, 'upstream_invalid_response', MESSAGE_INVALID); }
function customSourceWriteFailed() { return new GatewayError(502, 'custom_source_write_failed', MESSAGE_CUSTOM_WRITE_FAILED); }
function customTargetMismatch(extra) { return new GatewayError(422, 'invalid_request', MESSAGE_CUSTOM_TARGET_NOT_GATEWAY, extra); }
function customSettingsChanged(extra) { return new GatewayError(422, 'invalid_request', MESSAGE_CUSTOM_SETTINGS_CHANGED, extra); }
function customSourceWritePartial(extra) { return new GatewayError(502, 'custom_source_write_partial', MESSAGE_CUSTOM_WRITE_PARTIAL, extra); }
function attemptReleased() { return new GatewayError(409, 'not_connected', MESSAGE_ATTEMPT_RELEASED); }
function logoutLocalClearFailed() { return new GatewayError(502, 'logout_local_clear_failed', MESSAGE_LOGOUT_LOCAL_CLEAR_FAILED); }
function relayUnavailable() { return new GatewayError(503, 'relay_unavailable', MESSAGE_RELAY_UNAVAILABLE); }
function relayPreconditionFailed(extra) { return new GatewayError(422, 'invalid_request', MESSAGE_RELAY_PRECONDITION, extra); }
function relaySyncPartial(extra) { return new GatewayError(502, 'custom_source_write_partial', MESSAGE_RELAY_SYNC_FAILED, extra); }

// cancel() 返回 Promise：流已 errored 时会以 stored error 拒绝，未处理的 rejection
// 会击穿 ST 的 uncaughtException 处理器（exitProcess，整个 ST 退出）。统一走这里。
function cancelBodyQuietly(response) {
    try {
        const body = response && response.body;
        if (body && typeof body.cancel === 'function') {
            Promise.resolve(body.cancel()).catch(() => {});
        }
    } catch {
        // 同步异常同样吞掉：cancel 失败不影响错误语义。
    }
}

function sendJson(res, status, payload) {
    res.statusCode = status;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(JSON.stringify(payload));
}

function sendError(res, error) {
    if (error instanceof GatewayError) {
        const payload = error.extra && typeof error.extra === 'object'
            ? { ...error.extra, code: error.code, message: error.message }
            : { code: error.code, message: error.message };
        sendJson(res, error.status, { error: payload });
        return;
    }
    sendJson(res, 500, { error: { code: 'internal_error', message: MESSAGE_INTERNAL } });
}

// ===== F1 Host allowlist =====
// Host 头解析：去端口、小写、去 IPv6 方括号；缺失/畸形/多冒号未加方括号一律
// null（随后 403 host_not_allowed）。只做 hostname 精确比较，不信任
// X-Forwarded-Host（反代必须把实际 Host 透传并加入 allowedHosts）。
function normalizeHostHeader(raw) {
    if (typeof raw !== 'string') return null;
    const value = raw.trim();
    if (value.length === 0 || value.length > 1024) return null;
    if (/[\s/\\]/.test(value)) return null;
    if (value.startsWith('[')) {
        const close = value.indexOf(']');
        if (close < 0) return null;
        const host = value.slice(1, close);
        const rest = value.slice(close + 1);
        if (host.length === 0 || /[\s/\\]/.test(host)) return null;
        if (rest !== '' && !/^:\d+$/.test(rest)) return null;
        return host.toLowerCase();
    }
    const colon = value.indexOf(':');
    if (colon >= 0) {
        if (value.indexOf(':', colon + 1) >= 0) return null; // 未加括号的 IPv6 Host 非法
        if (!/^\d+$/.test(value.slice(colon + 1))) return null;
        return value.slice(0, colon).toLowerCase();
    }
    return value.toLowerCase();
}

// allowedHosts 配置项归一化：每项非空字符串 → 去空白、小写、去 IPv6 方括号；
// 允许写 host:port（按 host 比较）。空数组/缺省 = 只允许 loopback 默认集。
function normalizeAllowedHosts(value) {
    const entries = [];
    for (const item of value) {
        if (typeof item !== 'string') return null;
        const raw = item.trim().toLowerCase();
        if (raw.length === 0) return null;
        // 配置项允许裸 IPv6（Host 头的裸 IPv6 仍然非法）。
        const normalized = raw.indexOf(':') >= 0 && !raw.startsWith('[')
            && raw.split(':').length > 2
            ? raw
            : normalizeHostHeader(raw);
        if (!normalized) return null;
        if (!entries.includes(normalized)) entries.push(normalized);
    }
    return entries;
}

// 身份/同源校验之前的统一 Host 闸（所有路由，含 GET）。不匹配 → 403
// host_not_allowed，不泄露配置内容。
function assertAllowedHost(req, allowedHosts) {
    const headers = (req && req.headers) || {};
    const hostname = normalizeHostHeader(headers.host);
    if (!hostname || !allowedHosts.has(hostname)) throw hostNotAllowed();
}

// 身份只取 ST 注入的 req.user.directories；不读请求体/query/头的 user id，
// 也不回落到默认用户目录。
function requireDirectories(req) {
    const user = req && req.user;
    const directories = user && user.directories;
    if (!directories || typeof directories !== 'object'
        || typeof directories.root !== 'string' || directories.root.length === 0) {
        throw forbidden();
    }
    return directories;
}

function normalizeBinding(raw) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) {
        return null;
    }
    if (/[\r\n\x00-\x1f\x7f]/.test(raw)) {
        return null;
    }
    return raw;
}

// 连接记录统一形态：readBinding 兼容两种返回——原始 key 字符串（旧测试/旧
// 适配器，无登录凭据）与 {loginCredential, key, username, customKeys}（v3
// secrets-binding 适配器）。key 一律过 normalizeBinding（长度上限、剔除控制
// 字符）；custom_keys（插件写入过的 Custom key 历史）缺失 → []，非法 → null
// （fail-closed：坏归属列表不当作清理依据）。任何不合格形态返回 null。
// 已释放接入令牌列表：缺失/空数组等价；坏项或超上限按记录不可用处理
// （与信封解析 fail-closed 口径一致），避免迟到请求绕过持久化墓碑。
function normalizeReleasedAttempts(value) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > 32) return null;
    const seen = new Set();
    const out = [];
    for (const item of value) {
        if (typeof item !== 'string' || !isValidAttemptId(item) || seen.has(item)) return null;
        seen.add(item);
        out.push(item);
    }
    return out;
}

function normalizeBindingRecord(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') {
        const key = normalizeBinding(raw);
        return key
            ? { key, loginCredential: null, username: null, customKeys: [], authGeneration: '', attemptId: '', releasedAttempts: [], relayOwnership: null }
            : null;
    }
    if (isPlainObject(raw)) {
        const key = normalizeBinding(raw.key);
        if (!key) return null;
        const loginCredential = typeof raw.loginCredential === 'string'
            ? normalizeBinding(raw.loginCredential)
            : null;
        const username = typeof raw.username === 'string' && raw.username.length > 0
            && !/[\r\n\x00-\x1f\x7f]/.test(raw.username) && raw.username.length <= 512
            ? raw.username
            : null;
        const customKeys = normalizeCustomKeys(raw.customKeys);
        if (customKeys === null) return null;
        // 代际原样透传（缺失 → 空串）。它是「这条记录是哪次重绑写下的」的
        // 唯一标识，任何归一化层丢掉它，摘要面立刻退化成「总是判不出换代」。
        const authGeneration = typeof raw.authGeneration === 'string'
            ? raw.authGeneration
            : '';
        const attemptId = typeof raw.attemptId === 'string' && isValidAttemptId(raw.attemptId)
            ? raw.attemptId
            : '';
        const releasedAttempts = normalizeReleasedAttempts(raw.releasedAttempts);
        if (releasedAttempts === null) return null;
        const relayOwnership = raw.relayOwnership && typeof raw.relayOwnership === 'object'
            && !Array.isArray(raw.relayOwnership)
            ? raw.relayOwnership
            : null;
        return {
            key, loginCredential, username, customKeys, authGeneration, attemptId, releasedAttempts, relayOwnership,
        };
    }
    return null;
}

// 当前持久化接入令牌已被释放（墓碑落盘）：恢复/核对路径不得再激活旧
// relay 凭据，必须 fail-closed 清理插件产物。
function currentAttemptReleased(record) {
    if (!record || typeof record.attemptId !== 'string' || record.attemptId === '') return false;
    return Array.isArray(record.releasedAttempts) && record.releasedAttempts.includes(record.attemptId);
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value, maxLength) {
    if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) throw invalidResponse();
    return value;
}

// catalog 原契约五键投影：未知协议面/模态整包拒绝（fail-closed），未知字段丢弃，
// 文本仅做长度上限校验、不改写内容。classification_name 未归类时保持省略。
// 该函数服务于 B3 之后的 /models 线形状（gateway-client 已把 /me/models 的
// data[].id 映射为 items[].name 并做过严格校验，这里保持同一投影纪律）。
function projectCatalog(payload) {
    if (!isPlainObject(payload) || !Array.isArray(payload.items)) {
        throw invalidResponse();
    }
    const items = payload.items.map((item) => {
        if (!isPlainObject(item)) {
            throw invalidResponse();
        }
        const projected = {
            name: requireString(item.name, 512),
            protocol_faces: requireFaces(item.protocol_faces),
        };
        if (item.modality !== undefined) {
            if (typeof item.modality !== 'string'
                || !['text', 'image', 'embedding', 'tts', 'video'].includes(item.modality)) {
                throw invalidResponse();
            }
            projected.modality = item.modality;
        }
        if (item.capabilities !== undefined) {
            if (typeof item.capabilities !== 'string' || item.capabilities.length > 8192) {
                throw invalidResponse();
            }
            projected.capabilities = item.capabilities;
        }
        if (item.classification_name !== undefined) {
            projected.classification_name = requireString(item.classification_name, 512);
        }
        return projected;
    });
    return { items };
}

function requireFaces(value) {
    if (!Array.isArray(value)) throw invalidResponse();
    const faces = [];
    for (const face of value) {
        if (typeof face !== 'string'
            || !['chat', 'responses', 'anthropic', 'image', 'tts', 'embedding', 'video'].includes(face)) {
            throw invalidResponse();
        }
        if (!faces.includes(face)) faces.push(face);
    }
    return faces;
}

async function readBoundedBody(response, maxBytes) {
    const body = response && response.body;
    if (body && typeof body.getReader === 'function') {
        const reader = body.getReader();
        const chunks = [];
        let total = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                if (!value) {
                    continue;
                }
                total += value.byteLength;
                if (total > maxBytes) {
                    try {
                        await reader.cancel();
                    } catch {
                        // 取消失败不影响拒绝结论。
                    }
                    throw invalidResponse();
                }
                chunks.push(Buffer.from(value));
            }
        } catch (error) {
            if (error instanceof GatewayError) {
                throw error;
            }
            throw upstreamUnavailable();
        }
        return Buffer.concat(chunks).toString('utf8');
    }
    throw invalidResponse();
}

// ===== POST /plan（B2 防截断分节）=====

// /plan 是写面（消耗额度）：无 req.user 直接 401；user 存在但目录非法仍按 403。
function planRequireDirectories(req) {
    if (!req || typeof req !== 'object' || !req.user || typeof req.user !== 'object') {
        throw unauthorized();
    }
    return requireDirectories(req);
}

// 写操作同源校验（fail-closed）：浏览器自带的 Sec-Fetch-Site: same-origin 直接放行；
// 否则要求 Origin 与请求自身 Host+协议同源（反代场景读 X-Forwarded-Proto，直连按 http）。
// 缺 Origin 且非同源 fetch 元数据、跨源、解析失败一律 403。
function assertOriginMatchesHost(req) {
    const headers = (req && req.headers) || {};
    const origin = typeof headers.origin === 'string' ? headers.origin : '';
    const host = typeof headers.host === 'string' ? headers.host : '';
    if (origin.length === 0 || host.length === 0) throw originForbidden();
    let parsed;
    try {
        parsed = new URL(origin);
    } catch {
        throw originForbidden();
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw originForbidden();
    const forwarded = typeof headers['x-forwarded-proto'] === 'string'
        ? headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase()
        : '';
    const requestProto = forwarded === 'https' ? 'https' : 'http';
    if (parsed.protocol !== `${requestProto}:`) throw originForbidden();
    if (parsed.host.toLowerCase() !== host.toLowerCase()) throw originForbidden();
}

function assertSameOrigin(req) {
    const headers = (req && req.headers) || {};
    if (headers['sec-fetch-site'] === 'same-origin') return;
    assertOriginMatchesHost(req);
}

// GET 读面的同源软闸（/connect/status 会触发上游轮询，不能只靠默认 CORS）：
// 跨源 fetch（CORS 模式）必带 Origin——Origin 在场且与 Host+协议不同源 → 403；
// Sec-Fetch-Site: cross-site → 403。同源 GET 通常不带 Origin → 放行。
function assertSameOriginForGet(req) {
    const headers = (req && req.headers) || {};
    const fetchSite = typeof headers['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'] : '';
    if (fetchSite === 'same-origin' || fetchSite === 'none') return;
    if (fetchSite === 'cross-site') throw originForbidden();
    const origin = typeof headers.origin === 'string' ? headers.origin : '';
    if (origin.length === 0) return;
    assertSameOrigin(req);
}

// I5：GET /connect/status 会触发上游轮询并可能写密钥库，同源闸比普通读面
// 更严，但不得因为需求头缺失而阻断局域网/旧浏览器部署：
// - Sec-Fetch-Site 存在 → 必须恰为 same-origin（same-site / cross-site /
//   none 等一律 403）；
// - Origin 存在 → 必须与请求自身 Host+协议精确同源（反代读 X-Forwarded-Proto）；
// - 两者都缺失（非安全上下文/旧浏览器不发这些头，同源 GET 也无 Origin）→
//   放行，只依赖 Host allowlist 与轮询会话密钥的安全边界。
// Host 闸仍由调用方前置执行。
function assertConnectStatusOrigin(req) {
    const headers = (req && req.headers) || {};
    const fetchSite = typeof headers['sec-fetch-site'] === 'string'
        ? headers['sec-fetch-site'].trim().toLowerCase()
        : '';
    if (fetchSite.length > 0 && fetchSite !== 'same-origin') throw originForbidden();
    const origin = typeof headers.origin === 'string' ? headers.origin : '';
    if (origin.length === 0) return;
    assertOriginMatchesHost(req);
}

// /plan 每用户固定窗口限频（评审 E）：键为 req.user.directories.root；
// 默认 6 次/分；窗口从该用户第一次请求起算。返回 take(root)，超限抛 429。
function createPlanRateLimiter(limitPerMinute, now, windowMs) {
    const buckets = new Map();
    return function take(root) {
        const current = now();
        let bucket = buckets.get(root);
        if (!bucket || current < bucket.start || current - bucket.start >= windowMs) {
            bucket = { start: current, count: 0 };
            buckets.set(root, bucket);
        }
        if (bucket.count >= limitPerMinute) {
            throw new GatewayError(429, 'rate_limited', MESSAGE_RATE_LIMITED);
        }
        bucket.count += 1;
    };
}

// B3 查询面统一限频：按登录凭据 60 次/分 + 按 directories.root 60 次/分
// （独立实例；各自固定窗口，窗口从该键第一次请求起算）。两个桶先判定后同时
// 计数，避免一个桶已超限时另一个桶仍被消耗。凭据只作内存 Map 键，不落日志。
function createQueryRateLimiter(limitPerMinute, now, windowMs) {
    const byRoot = new Map();
    const byCredential = new Map();
    // W2：登录凭据会随重新授权轮换（cap=1 下每次连接一条新凭据），旧桶
    // 过期后必须清掉，否则 Map 随进程寿命无限累积原始凭据。超过阈值时
    // 顺带清扫两个 Map 的过期桶；正常规模下不做额外遍历。
    const PRUNE_THRESHOLD = 256;

    function pruneExpired(map, current) {
        for (const [key, bucket] of map) {
            if (current < bucket.start || current - bucket.start >= windowMs) {
                map.delete(key);
            }
        }
    }

    function bucketFor(map, key) {
        const current = now();
        let bucket = map.get(key);
        if (!bucket || current < bucket.start || current - bucket.start >= windowMs) {
            if (map.size >= PRUNE_THRESHOLD) pruneExpired(map, current);
            bucket = { start: current, count: 0 };
            map.set(key, bucket);
        }
        return bucket;
    }

    return function take(root, credential) {
        if (typeof root !== 'string' || root.length === 0
            || typeof credential !== 'string' || credential.length === 0) {
            throw new GatewayError(429, 'rate_limited', MESSAGE_RATE_LIMITED);
        }
        const rootBucket = bucketFor(byRoot, root);
        const credentialBucket = bucketFor(byCredential, credential);
        if (rootBucket.count >= limitPerMinute || credentialBucket.count >= limitPerMinute) {
            throw new GatewayError(429, 'rate_limited', MESSAGE_RATE_LIMITED);
        }
        rootBucket.count += 1;
        credentialBucket.count += 1;
    };
}

// 请求体：ST 全局 bodyparser 通常已解析 req.body；未解析时回退读流（带上限）。
// 体积闸（评审 F）：Content-Length 头、已解析对象的序列化长度、字符串 body
// 长度都在解析/上游调用之前检查；任何解析失败都按 422 拒绝，不猜字段。
// invalidFactory 允许不同路由使用各自的固定 422 文案（/apply-model 与 /plan
// 的请求体形状不同）。
// /release-custom-key 的可选请求体：空体或 `{attempt_id?:string}`，严格白名单。
function readOptionalStrictBody(req, maxBytes, validate) {
    const headers = (req && req.headers) || {};
    const declaredLength = headers['content-length'];
    if (declaredLength !== undefined && declaredLength !== null) {
        const declared = Number(declaredLength);
        if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
            throw invalidRequest();
        }
    }
    const parse = (raw) => {
        if (raw === undefined || raw === null) return validate({});
        if (typeof raw === 'string') {
            if (Buffer.byteLength(raw, 'utf8') > maxBytes) throw invalidRequest();
            if (raw.trim() === '') return validate({});
            let parsed;
            try { parsed = JSON.parse(raw); } catch { throw invalidRequest(); }
            return validate(parsed);
        }
        if (typeof raw === 'object') {
            let serialized;
            try { serialized = JSON.stringify(raw); } catch { throw invalidRequest(); }
            if (typeof serialized !== 'string'
                || Buffer.byteLength(serialized, 'utf8') > maxBytes) {
                throw invalidRequest();
            }
        }
        return validate(raw);
    };
    if (req && req.body !== undefined) {
        const rawBody = req.rawBody;
        if (rawBody !== undefined && rawBody !== null) {
            const rawSize = typeof rawBody === 'string'
                ? Buffer.byteLength(rawBody, 'utf8')
                : (Buffer.isBuffer(rawBody) || rawBody instanceof Uint8Array ? rawBody.byteLength : null);
            if (rawSize === null || rawSize > maxBytes) throw invalidRequest();
        } else if (typeof req.body !== 'string'
            && (declaredLength === undefined || declaredLength === null)
            && typeof headers['transfer-encoding'] === 'string'
            && headers['transfer-encoding'].toLowerCase().split(',')
                .some((part) => part.trim() === 'chunked')) {
            // Express 已把 chunked 请求解析成对象后原始字节长度不可知；没有
            // Content-Length/rawBody 就无法证明未超 1 KiB，按契约 fail-closed 拒绝。
            throw invalidRequest();
        }
        return Promise.resolve(parse(req.body));
    }
    if (!req || typeof req.on !== 'function' || req.readableEnded) {
        return Promise.resolve(validate({}));
    }
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const fail = () => {
            if (settled) return;
            settled = true;
            reject(invalidRequest());
        };
        req.on('data', (chunk) => {
            if (settled) return;
            total += chunk ? chunk.length : 0;
            if (total > maxBytes) {
                fail();
                return;
            }
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        });
        req.on('end', () => {
            if (settled) return;
            settled = true;
            try {
                resolve(parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
                reject(invalidRequest());
            }
        });
        req.on('error', fail);
        req.on('aborted', fail);
    });
}

function readOptionalReleaseBody(req) {
    return readOptionalStrictBody(req, RELEASE_CUSTOM_KEY_BODY_MAX, (value) => {
        if (!isPlainObject(value)) throw invalidRequest();
        for (const key of Object.keys(value)) {
            if (key !== 'attempt_id' && key !== 'auth_generation' && key !== 'pending_only') {
                throw invalidRequest();
            }
        }
        const attemptId = value.attempt_id;
        if (attemptId !== undefined) {
            if (!isValidAttemptId(attemptId)) throw invalidRequest();
        }
        const authGeneration = value.auth_generation;
        if (authGeneration !== undefined) {
            if (typeof authGeneration !== 'string' || authGeneration.length > 64
                || /[\r\n\x00-\x1f\x7f]/.test(authGeneration)) {
                throw invalidRequest();
            }
        }
        const pendingOnly = value.pending_only;
        if (pendingOnly !== undefined && typeof pendingOnly !== 'boolean') throw invalidRequest();
        return {
            attemptId: attemptId === undefined ? null : attemptId,
            authGeneration: authGeneration === undefined ? null : authGeneration,
            pendingOnly: pendingOnly === true,
        };
    });
}

function readOptionalRelaySyncBody(req) {
    return readOptionalStrictBody(req, RELAY_SYNC_BODY_MAX, (value) => {
        if (!isPlainObject(value)) throw invalidRequest();
        for (const key of Object.keys(value)) {
            if (key !== 'attempt_id') throw invalidRequest();
        }
        const attemptId = value.attempt_id;
        if (attemptId !== undefined && !isValidAttemptId(attemptId)) throw invalidRequest();
        return { attemptId: attemptId === undefined ? null : attemptId };
    });
}

function readPlanBody(req, maxBytes, invalidFactory) {
    const makeInvalid = typeof invalidFactory === 'function' ? invalidFactory : invalidRequest;
    const headers = (req && req.headers) || {};
    const declaredLength = headers['content-length'];
    if (declaredLength !== undefined && declaredLength !== null) {
        const declared = Number(declaredLength);
        if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
            throw makeInvalid();
        }
    }
    if (req && isPlainObject(req.body)) {
        let serialized;
        try {
            serialized = JSON.stringify(req.body);
        } catch {
            throw makeInvalid();
        }
        if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > maxBytes) {
            throw makeInvalid();
        }
        return req.body;
    }
    if (req && typeof req.body === 'string') {
        if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
            throw makeInvalid();
        }
        try {
            return JSON.parse(req.body);
        } catch {
            throw makeInvalid();
        }
    }
    if (!req || typeof req.on !== 'function' || req.readableEnded) throw makeInvalid();
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const fail = () => {
            if (settled) return;
            settled = true;
            reject(makeInvalid());
        };
        req.on('data', (chunk) => {
            if (settled) return;
            total += chunk ? chunk.length : 0;
            if (total > maxBytes) {
                settled = true;
                reject(makeInvalid());
                return;
            }
            chunks.push(Buffer.from(chunk));
        });
        req.on('end', () => {
            if (settled) return;
            settled = true;
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
                reject(makeInvalid());
            }
        });
        req.on('error', fail);
        req.on('aborted', fail);
    });
}

// 严格白名单：恰好 {"model": 非空 string, "prompt": 非空 string}，未知字段/类型错 → 422。
function validatePlanBody(payload) {
    if (!isPlainObject(payload)) throw invalidRequest();
    const keys = Object.keys(payload);
    if (keys.length !== 2 || !keys.includes('model') || !keys.includes('prompt')) {
        throw invalidRequest();
    }
    const model = payload.model;
    const prompt = payload.prompt;
    if (typeof model !== 'string' || model.length === 0 || model.length > PLAN_MODEL_MAX) {
        throw invalidRequest();
    }
    if (typeof prompt !== 'string' || prompt.length === 0 || prompt.length > PLAN_PROMPT_MAX) {
        throw invalidRequest();
    }
    return { model, prompt };
}

// /apply-model 严格白名单：恰好 {"model": 非空 string, "switchSource": boolean}。
// switchSource 只表达「用户在确认弹窗里同意了切换 source」；服务端不写 ST 设置，
// 切换仍由 UI 在确认后执行。
function validateApplyModelBody(payload) {
    if (!isPlainObject(payload)) throw invalidApplyModelRequest();
    const keys = Object.keys(payload);
    const allowedKeys = ['model', 'switchSource', 'attempt_id'];
    if (keys.length < 2 || keys.length > 3
        || !keys.includes('model') || !keys.includes('switchSource')
        || keys.some((key) => !allowedKeys.includes(key))) {
        throw invalidApplyModelRequest();
    }
    const model = payload.model;
    if (typeof model !== 'string' || model.length === 0 || model.length > PLAN_MODEL_MAX) {
        throw invalidApplyModelRequest();
    }
    if (typeof payload.switchSource !== 'boolean') throw invalidApplyModelRequest();
    let attemptId = null;
    if (payload.attempt_id !== undefined) {
        if (typeof payload.attempt_id !== 'string'
            || !/^[A-Za-z0-9_-]{1,128}$/.test(payload.attempt_id)) {
            throw invalidApplyModelRequest();
        }
        attemptId = payload.attempt_id;
    }
    return { model, switchSource: payload.switchSource, attemptId };
}

// 请求体里 JSON 序列化后的字符数；不可序列化按超限处理（fail-closed）。
function serializedCharCount(value) {
    try {
        const serialized = JSON.stringify(value);
        return typeof serialized === 'string' ? serialized.length : null;
    } catch {
        return null;
    }
}

function validateMemoryModelField(payload, invalid) {
    const model = payload.model;
    if (typeof model !== 'string' || model.length === 0 || model.length > MEMORY_MODEL_MAX) {
        throw invalid();
    }
    return model;
}

function hasExactKeys(value, keys) {
    const own = Object.keys(value);
    return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

// assistant 的 tool_calls：1–16 项，每项恰好 {id, type:'function', function:{name, arguments}}。
// 只回传重建后的白名单字段；任何多余键、类型错或越界都判非法。
function validateMemoryToolCalls(raw, invalid) {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > MEMORY_TOOL_CALLS_MAX) {
        throw invalid();
    }
    const checked = [];
    for (const call of raw) {
        if (!isPlainObject(call) || !hasExactKeys(call, ['id', 'type', 'function'])) throw invalid();
        if (typeof call.id !== 'string' || call.id.length < 1 || call.id.length > MEMORY_TOOL_CALL_ID_MAX) {
            throw invalid();
        }
        if (call.type !== 'function') throw invalid();
        const fn = call.function;
        if (!isPlainObject(fn) || !hasExactKeys(fn, ['name', 'arguments'])) throw invalid();
        if (typeof fn.name !== 'string' || fn.name.length < 1 || fn.name.length > MEMORY_TOOL_CALL_NAME_MAX) {
            throw invalid();
        }
        if (typeof fn.arguments !== 'string' || fn.arguments.length > MEMORY_TOOL_CALL_ARGUMENTS_MAX) {
            throw invalid();
        }
        checked.push({
            id: call.id,
            type: 'function',
            function: { name: fn.name, arguments: fn.arguments },
        });
    }
    return checked;
}

// /memory/count 严格白名单：{model, messages, tools?, tool_choice?, response_format?}。
// messages 每项按角色只收 role / content（assistant 可带 tool_calls，tool 可带
// tool_call_id）；tools / tool_choice / response_format 按契约校验后原样转发。
// 只回传校验过的字段，不把入口对象直接转给上游。
function validateMemoryCountBody(payload) {
    if (!isPlainObject(payload)) throw invalidMemoryCountRequest();
    const allowedTop = ['model', 'messages', 'tools', 'tool_choice', 'response_format'];
    if (!Object.keys(payload).every((key) => allowedTop.includes(key))) throw invalidMemoryCountRequest();
    const model = validateMemoryModelField(payload, invalidMemoryCountRequest);
    const messages = payload.messages;
    if (!Array.isArray(messages) || messages.length < 1) {
        throw invalidMemoryCountRequest();
    }

    let total = 0;
    const checked = [];
    for (const item of messages) {
        if (!isPlainObject(item)) throw invalidMemoryCountRequest();
        const role = item.role;
        if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') {
            throw invalidMemoryCountRequest();
        }
        const allowedItemKeys = role === 'assistant'
            ? ['role', 'content', 'tool_calls']
            : role === 'tool'
                ? ['role', 'content', 'tool_call_id']
                : ['role', 'content'];
        if (!Object.keys(item).every((key) => allowedItemKeys.includes(key))) {
            throw invalidMemoryCountRequest();
        }

        const hasContent = Object.prototype.hasOwnProperty.call(item, 'content');
        let content;
        if (hasContent) {
            content = item.content;
            if (typeof content !== 'string' || content.length > MEMORY_CONTENT_MAX) {
                throw invalidMemoryCountRequest();
            }
        }

        if (role === 'assistant') {
            const hasToolCalls = Object.prototype.hasOwnProperty.call(item, 'tool_calls');
            let toolCalls;
            if (hasToolCalls) {
                toolCalls = validateMemoryToolCalls(item.tool_calls, invalidMemoryCountRequest);
            }
            // 带非空 tool_calls 时 content 可省略或为空串；否则必须是非空字符串。
            if (!hasToolCalls && (!hasContent || content.length === 0)) {
                throw invalidMemoryCountRequest();
            }
            if (hasContent) total += content.length;
            const entry = { role };
            if (hasContent) entry.content = content;
            if (hasToolCalls) entry.tool_calls = toolCalls;
            checked.push(entry);
            continue;
        }

        if (!hasContent || content.length === 0) throw invalidMemoryCountRequest();
        total += content.length;

        if (role === 'tool') {
            if (!Object.prototype.hasOwnProperty.call(item, 'tool_call_id')) {
                throw invalidMemoryCountRequest();
            }
            const toolCallId = item.tool_call_id;
            if (typeof toolCallId !== 'string'
                || toolCallId.length < 1
                || toolCallId.length > MEMORY_TOOL_CALL_ID_MAX) {
                throw invalidMemoryCountRequest();
            }
            checked.push({ role, content, tool_call_id: toolCallId });
            continue;
        }
        checked.push({ role, content });
    }
    if (total > MEMORY_CONTENT_TOTAL_MAX) throw invalidMemoryCountRequest();

    const result = { model, messages: checked };
    if (Object.prototype.hasOwnProperty.call(payload, 'tools')) {
        const tools = payload.tools;
        if (!Array.isArray(tools) || tools.length < 1 || tools.length > MEMORY_TOOLS_MAX) {
            throw invalidMemoryCountRequest();
        }
        for (const tool of tools) {
            if (!isPlainObject(tool)) throw invalidMemoryCountRequest();
            const length = serializedCharCount(tool);
            if (length === null || length > MEMORY_TOOL_MAX_CHARS) throw invalidMemoryCountRequest();
        }
        result.tools = tools;
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'tool_choice')) {
        if (!Object.prototype.hasOwnProperty.call(payload, 'tools')) throw invalidMemoryCountRequest();
        const toolChoice = payload.tool_choice;
        if (typeof toolChoice === 'string') {
            if (toolChoice !== 'auto' && toolChoice !== 'none' && toolChoice !== 'required') {
                throw invalidMemoryCountRequest();
            }
            result.tool_choice = toolChoice;
        } else if (isPlainObject(toolChoice) && hasExactKeys(toolChoice, ['type', 'function'])) {
            const fn = toolChoice.function;
            if (toolChoice.type !== 'function'
                || !isPlainObject(fn)
                || !hasExactKeys(fn, ['name'])
                || typeof fn.name !== 'string'
                || fn.name.length < 1
                || fn.name.length > MEMORY_TOOL_CHOICE_NAME_MAX) {
                throw invalidMemoryCountRequest();
            }
            result.tool_choice = { type: 'function', function: { name: fn.name } };
        } else {
            throw invalidMemoryCountRequest();
        }
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'response_format')) {
        const responseFormat = payload.response_format;
        if (!isPlainObject(responseFormat)) throw invalidMemoryCountRequest();
        const length = serializedCharCount(responseFormat);
        if (length === null || length > MEMORY_RESPONSE_FORMAT_MAX) throw invalidMemoryCountRequest();
        result.response_format = responseFormat;
    }
    return result;
}

// /memory/chat 严格白名单：{model, messages, task?, response_format?}。
// messages 每项恰好 {role, content}，role 只收 system / user / assistant；
// task 默认 state；response_format 只允许 task:'summary'。
function validateMemoryChatBody(payload) {
    if (!isPlainObject(payload)) throw invalidMemoryChatRequest();
    const allowedTop = ['model', 'messages', 'task', 'response_format'];
    if (!Object.keys(payload).every((key) => allowedTop.includes(key))) throw invalidMemoryChatRequest();
    const model = validateMemoryModelField(payload, invalidMemoryChatRequest);
    const messages = payload.messages;
    if (!Array.isArray(messages) || messages.length < 1 || messages.length > MEMORY_MESSAGES_MAX) {
        throw invalidMemoryChatRequest();
    }
    let total = 0;
    const checked = [];
    for (const item of messages) {
        if (!isPlainObject(item) || !hasExactKeys(item, ['role', 'content'])) {
            throw invalidMemoryChatRequest();
        }
        const { role, content } = item;
        if (role !== 'system' && role !== 'user' && role !== 'assistant') {
            throw invalidMemoryChatRequest();
        }
        if (typeof content !== 'string' || content.length === 0 || content.length > MEMORY_CONTENT_MAX) {
            throw invalidMemoryChatRequest();
        }
        total += content.length;
        checked.push({ role, content });
    }
    if (total > MEMORY_CONTENT_TOTAL_MAX) throw invalidMemoryChatRequest();

    let task = 'state';
    if (Object.prototype.hasOwnProperty.call(payload, 'task')) {
        if (!MEMORY_CHAT_TASKS.includes(payload.task)) throw invalidMemoryChatRequest();
        task = payload.task;
    }
    const result = { model, messages: checked, task };
    if (Object.prototype.hasOwnProperty.call(payload, 'response_format')) {
        if (task !== 'summary') throw invalidMemoryChatRequest();
        const responseFormat = payload.response_format;
        if (!isPlainObject(responseFormat)) throw invalidMemoryChatRequest();
        const length = serializedCharCount(responseFormat);
        if (length === null || length > MEMORY_RESPONSE_FORMAT_MAX) throw invalidMemoryChatRequest();
        result.response_format = responseFormat;
    }
    return result;
}

// /memory/metadata 严格白名单：恰含 target、expectedIntegrity、initialize、patch；
// 任意层级出现自有 __proto__ 键即拒绝（constructor / prototype 是普通数据键）。
function isJsonObjectValue(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function validateMemoryMetadataTarget(target) {
    if (!isJsonObjectValue(target)) throw invalidMemoryMetadataRequest();
    if (target.kind === 'single') {
        if (!hasExactKeys(target, ['kind', 'avatarUrl', 'chatId'])) throw invalidMemoryMetadataRequest();
        const { avatarUrl, chatId } = target;
        if (typeof avatarUrl !== 'string' || !avatarUrl.endsWith('.png')
            || !isCanonicalIdentifier(avatarUrl)) {
            throw invalidMemoryMetadataRequest();
        }
        if (!isCanonicalIdentifier(avatarUrl.slice(0, -4))) throw invalidMemoryMetadataRequest();
        if (!isCanonicalIdentifier(chatId)) throw invalidMemoryMetadataRequest();
        return { kind: 'single', avatarUrl, chatId };
    }
    if (target.kind === 'group') {
        if (!hasExactKeys(target, ['kind', 'chatId'])) throw invalidMemoryMetadataRequest();
        if (!isCanonicalIdentifier(target.chatId)) throw invalidMemoryMetadataRequest();
        return { kind: 'group', chatId: target.chatId };
    }
    throw invalidMemoryMetadataRequest();
}

function validateMemoryMetadataBody(payload) {
    if (!isJsonObjectValue(payload)) throw invalidMemoryMetadataRequest();
    if (containsForbiddenProtoKey(payload)) throw invalidMemoryMetadataRequest();
    if (!hasExactKeys(payload, ['target', 'expectedIntegrity', 'initialize', 'patch'])) {
        throw invalidMemoryMetadataRequest();
    }
    const target = validateMemoryMetadataTarget(payload.target);
    if (typeof payload.expectedIntegrity !== 'string') throw invalidMemoryMetadataRequest();
    if (typeof payload.initialize !== 'boolean') throw invalidMemoryMetadataRequest();
    const patch = payload.patch;
    if (!isJsonObjectValue(patch)) throw invalidMemoryMetadataRequest();
    const patchKeys = Object.keys(patch);
    if (patchKeys.length < 1 || patchKeys.length > 2) throw invalidMemoryMetadataRequest();
    for (const key of patchKeys) {
        if (key !== 'apercus_memory' && key !== 'apercus_state') {
            throw invalidMemoryMetadataRequest();
        }
        if (!isJsonObjectValue(patch[key])) throw invalidMemoryMetadataRequest();
    }
    return {
        target,
        expectedIntegrity: payload.expectedIntegrity,
        initialize: payload.initialize,
        patch,
    };
}

// 以下取值对照网关契约 data-8（docs/api/api.md，v0.7）。未知或缺失的 accuracy /
// 非 request 的 scope 直接按 count_invalid_response 处理；countedBy 只在网关给出
// 实际机制字符串时透传，不写占位值。
const COUNT_OBJECT = 'chat.completions.count';
const COUNT_ACCURACY_VALUES = ['exact', 'approx', 'rough'];
const COUNT_SCOPE_VALUE = 'request';
// 网关只在 approx 且实测无负偏差（或厂商声明保守上界）时给 upper；exact 恒不附。
const COUNT_BOUND_VALUE = 'upper';
const COUNT_INPUT_TOKENS_MAX = 2147483647;
const COUNT_TOKENIZER_KEYS = ['id', 'family', 'encoding', 'version'];
// 这两类上游失败在预检计数里不是路由错误，而是「拿不到数」：200 + unavailable。
const COUNT_SOFT_REASONS = Object.freeze({
    upstream_unavailable: 'count_failed',
    upstream_invalid_response: 'count_invalid_response',
});

function countUnavailable(model, reason) {
    return { status: 'unavailable', model, reason };
}

// 网关的非 200 状态码 → 插件的不可用原因。不读上游错误体，只按状态码归类。
// 404 是模型不存在或没有可用通道；网关版本早于该端点时未知路由也是 404，
// 会落进同一类。504 是网关等计数来源超时。
function countReasonForStatus(status) {
    if (status === 504) return 'count_timeout';
    if (status === 400 || status === 404 || status === 413 || status === 422) return 'count_unsupported';
    if (status === 429) return 'count_rate_limited';
    return 'count_failed';
}

function clipCountText(value, maxLength) {
    return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

// 网关预检计数的返回 → 插件投影。只取白名单字段；不合约的形态按「拿不到数」
// 处理，不抛错、不回显上游正文。未知/缺失 accuracy 或非 request scope 一律
// count_invalid_response；countedBy 只在网关给出 1–64 字符的字符串时透传，
// 超长按非法省略而不是截断。model 一律回请求里的那个，不回显上游的字符串。
function normalizeCountResult(payload, model) {
    const invalid = () => countUnavailable(model, 'count_invalid_response');
    if (!isPlainObject(payload) || payload.object !== COUNT_OBJECT) return invalid();
    const total = payload.input_tokens;
    if (!Number.isInteger(total) || total < 0 || total > COUNT_INPUT_TOKENS_MAX) return invalid();
    if (!COUNT_ACCURACY_VALUES.includes(payload.accuracy)) return invalid();
    if (payload.scope !== COUNT_SCOPE_VALUE) return invalid();
    const source = isPlainObject(payload.tokenizer) ? payload.tokenizer : {};
    const tokenizer = {};
    for (const key of COUNT_TOKENIZER_KEYS) {
        tokenizer[key] = clipCountText(source[key], 128);
    }
    const result = {
        status: 'ok',
        model,
        total,
        accuracy: payload.accuracy,
        scope: COUNT_SCOPE_VALUE,
        tokenizer,
    };
    if (typeof payload.counted_by === 'string'
        && payload.counted_by.length > 0
        && payload.counted_by.length <= 64) {
        result.countedBy = payload.counted_by;
    }
    if (payload.bound === COUNT_BOUND_VALUE) result.bound = COUNT_BOUND_VALUE;
    if (payload.converted === true) result.converted = true;
    return result;
}

// 单次上游调用：200 → {payload}；其他状态码 → {status}（不读也不回显正文）；
// 网络错误、运行时或网络层产生的超时、正文超限、坏 JSON → 抛 GatewayError。
// 不设插件侧超时，fetch 不带 signal：超时表现为 fetch 或读正文时抛出的运行时
// 错误，与连接失败一并映射 upstream_unavailable。TLS 一律 Node fetch 默认校验。
async function postPlanOnce(url, binding, payload, options) {
    try {
        const response = await options.fetchImpl(url, {
            method: 'POST',
            redirect: 'error',
            headers: {
                accept: 'application/json',
                'content-type': 'application/json',
                authorization: `Bearer ${binding}`,
            },
            body: JSON.stringify(payload),
        });
        if (!response) {
            throw upstreamUnavailable();
        }
        if (response.status !== 200) {
            // 不读也不回显正文；主动 cancel 释放连接（拒绝会被吞掉，见 cancelBodyQuietly 注释）。
            cancelBodyQuietly(response);
            return { status: response.status };
        }
        const text = await readBoundedBody(response, options.maxBytes);
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch {
            throw invalidResponse();
        }
        return { payload: parsed };
    } catch (error) {
        if (error instanceof GatewayError) {
            throw error;
        }
        throw upstreamUnavailable();
    }
}

// 单次调用的结果映射：401 → binding_invalidated，其他非 200 → upstream_unavailable，
// 200 → payload。不重试；401 刷新 key 后的重发也走这里，不再刷新、不再重发。
async function postPlan(url, binding, payload, options) {
    const outcome = await postPlanOnce(url, binding, payload, options);
    if (typeof outcome.status === 'number') {
        if (outcome.status === 401) {
            // chat 面的 403 还有 quota_insufficient / 注销反悔期等正常计费态，
            // 一概标失效会造成“额度耗尽 → 要求重新配对”的死循环；/plan 只有
            // 401（invalid_key / key 重置）进失效联动。
            throw bindingInvalidated();
        }
        throw upstreamUnavailable();
    }
    return outcome.payload;
}

// 预检计数：单次调用，不重试；非 200 不折叠成 502，而是带回状态码 {status}，
// 由调用方归类为不可用原因。数据面 401 抛 binding_invalidated，交给 key 刷新流程。
async function postCountOnce(url, binding, payload, options) {
    const outcome = await postPlanOnce(url, binding, payload, options);
    if (Object.hasOwn(outcome, 'payload')) return outcome;
    if (outcome.status === 401) throw bindingInvalidated();
    return outcome;
}

// 只取 choices[0].message.content；其余字段一概不出口。
function extractPlanText(payload) {
    if (!isPlainObject(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
        throw invalidResponse();
    }
    const message = payload.choices[0] && payload.choices[0].message;
    if (!isPlainObject(message) || typeof message.content !== 'string') {
        throw invalidResponse();
    }
    return message.content;
}

function createCore(deps) {
    const readBinding = deps && deps.readBinding;
    const fetchImpl = (deps && deps.fetchImpl) || globalThis.fetch;
    const connectTimeoutMs = (deps && deps.connectTimeoutMs) || DEFAULT_CONNECT_TIMEOUT_MS;
    const maxBytes = (deps && deps.maxBytes) || DEFAULT_MAX_BYTES;
    const planRateLimitPerMinute = deps && deps.planRateLimitPerMinute !== undefined
        ? deps.planRateLimitPerMinute
        : DEFAULT_PLAN_RATE_LIMIT_PER_MINUTE;
    const memoryChatRateLimitPerMinute = deps && deps.memoryChatRateLimitPerMinute !== undefined
        ? deps.memoryChatRateLimitPerMinute
        : DEFAULT_MEMORY_CHAT_RATE_LIMIT_PER_MINUTE;
    const memoryCountRateLimitPerMinute = deps && deps.memoryCountRateLimitPerMinute !== undefined
        ? deps.memoryCountRateLimitPerMinute
        : DEFAULT_MEMORY_COUNT_RATE_LIMIT_PER_MINUTE;
    const memoryMetadataRateLimitPerMinute = deps && deps.memoryMetadataRateLimitPerMinute !== undefined
        ? deps.memoryMetadataRateLimitPerMinute
        : DEFAULT_MEMORY_METADATA_RATE_LIMIT_PER_MINUTE;
    const applyModelRateLimitPerMinute = deps && deps.applyModelRateLimitPerMinute !== undefined
        ? deps.applyModelRateLimitPerMinute
        : DEFAULT_APPLY_MODEL_RATE_LIMIT_PER_MINUTE;
    const queryRateLimitPerMinute = deps && deps.queryRateLimitPerMinute !== undefined
        ? deps.queryRateLimitPerMinute
        : DEFAULT_QUERY_RATE_LIMIT_PER_MINUTE;
    const releaseRateLimitPerMinute = deps && deps.releaseRateLimitPerMinute !== undefined
        ? deps.releaseRateLimitPerMinute
        : DEFAULT_RELEASE_RATE_LIMIT_PER_MINUTE;
    const relaySyncRateLimitPerMinute = deps && deps.relaySyncRateLimitPerMinute !== undefined
        ? deps.relaySyncRateLimitPerMinute
        : DEFAULT_RELAY_SYNC_RATE_LIMIT_PER_MINUTE;
    const relayRuntime = deps && deps.relayRuntime ? deps.relayRuntime : null;
    // 插件 init 可把启动归属清理放到后台执行并把完成 promise 传进来：
    // 路由照常挂载，但每个请求在进入处理器前等待它落定，避免请求与启动清理
    // 交错写同一用户的 settings/secret。启动清理完成前中继运行时没有内存映射。
    const startupReady = deps && deps.startupReady
        && typeof deps.startupReady.then === 'function'
        ? deps.startupReady
        : null;
    const startupRoots = deps && deps.startupRoots instanceof Map
        ? deps.startupRoots
        : null;
    if (relayRuntime && (typeof relayRuntime.isListening !== 'function'
        || typeof relayRuntime.getUsableFaces !== 'function'
        || typeof relayRuntime.getOrigin !== 'function'
        || typeof relayRuntime.baseUrlForFace !== 'function'
        || typeof relayRuntime.activate !== 'function'
        || typeof relayRuntime.revokeRoot !== 'function')) {
        throw new TypeError('relayRuntime must provide relay lifecycle methods');
    }
    const verifiedFaces = deps && Array.isArray(deps.verifiedFaces)
        ? deps.verifiedFaces
        : VERIFIED_FACES;
    const responsesMounted = deps && deps.responsesMounted !== undefined
        ? deps.responsesMounted === true
        : RESPONSES_MOUNTED;
    // F1：allowedHosts 是额外允许的精确 host（生产由 APERCUS_ALLOWED_HOSTS
    // 注入）；缺省只允许 loopback 默认集。非法配置直接抛 TypeError（fail-closed：
    // 配置坏了不静默放宽）。
    const configuredHosts = deps && deps.allowedHosts !== undefined ? deps.allowedHosts : [];
    if (!Array.isArray(configuredHosts)) {
        throw new TypeError('allowedHosts must be an array of host strings');
    }
    const extraHosts = normalizeAllowedHosts(configuredHosts);
    if (extraHosts === null) {
        throw new TypeError('allowedHosts entries must be non-empty host strings');
    }
    const allowedHosts = new Set(DEFAULT_ALLOWED_HOSTS.concat(extraHosts));
    const loginProbeIntervalMs = deps && deps.loginProbeIntervalMs !== undefined
        ? deps.loginProbeIntervalMs
        : DEFAULT_LOGIN_PROBE_INTERVAL_MS;
    const now = (deps && deps.now) || Date.now;
    // 写路径只认注入（index.js 注入 secrets-binding 适配器）；缺省/非法一律按
    // null 处理——approved 因无处落盘而 fail-closed，绝不假装已授权。
    //
    // 四个会写 apercus_gateway 信封的适配器入口都包一层：写入成功即作废旧绑定
    // 「已确认清干净」的结论（见 lastCleanClearing）。否则一次干净 logout 之后
    // 重新登录、信封再被外部删除时，旧结论会被误复用到新绑定上，UI 因此不强清
    // 残留的插件 Custom key。入口是 writeBinding（领取写库）、refreshKey
    // （续期/刷新）、backfillAuthGeneration（补代际）与 writeCustomSourceKey
    // （apply-model 写 custom_keys 归属及其回滚）。
    const writeBindingRaw = deps && typeof deps.writeBinding === 'function'
        ? deps.writeBinding
        : null;
    const writeBinding = writeBindingRaw ? async (directories, record) => {
        const root = directories && directories.root;
        // 重绑/重连写库前立即撤销旧映射并 abort 在途请求：清理旧条目或写库
        // 失败期间旧 relay credential 不得继续可用。这里是写库前后的临时撤销，
        // 保留 mint 记录，让同账号同 key 重连且 ST 凭据一致时可恢复；logout/
        // release 等永久撤销已删除 mint，activateByHash 会拒绝旧凭据复活。
        let before = null;
        if (relayRuntime) {
            try { before = await readBindingRecordFor(directories); } catch { before = null; }
            try { relayRuntime.revokeRoot(root, { preserveMint: true }); } catch { /* fail-closed later */ }
        }
        const result = await writeBindingRaw(directories, record);
        if (result === true || (isPlainObject(result) && result.ok === true)) {
            forgetLastCleanClearing(directories);
            if (relayRuntime) {
                try { relayRuntime.revokeRoot(root, { preserveMint: true }); } catch { /* fail-closed later */ }
                // 同账号同 key 重连会保留 relay_ownership、ST active relay
                // credential 与既有 authGeneration（老信封缺失时补铸）：若
                // settings 仍精确指向该 face 且 ST 唯一条目就是该指纹，按
                // 指纹恢复内存映射，避免重连后中继持续 401。
                try {
                    let after = null;
                    try {
                        after = await readBindingRecordFor(directories);
                    } catch {
                        after = null;
                    }
                    // 只有写库前后仍是同一 key + username（同账号同 key 重连）时
                    // 才保留当前接入令牌，旧标签页仍可清理这次已完成/待完成的接入；
                    // 换账号/换 key 或读盘无法确认时写哨兵，旧令牌清理按 superseded
                    // 跳过，避免误删新绑定的凭据。进程重启后映射为空，未知令牌的
                    // 清理在 release 处放行（没有已知更新的接入）。
                    const sameBinding = !!(before && after
                        && before.key === after.key
                        && before.username === after.username);
                    if (!sameBinding && typeof root === 'string' && root.length > 0) {
                        relayAttemptByRoot.set(root, SUPERSEDED_ATTEMPT);
                    }
                    const restored = await reactivateRelayMappingFromRecord(directories, after);
                    if (!restored) {
                        // 重连期间 settings 可能被其他标签页改成第三方 URL 或变为
                        // 不可读：此时保留的 relay credential 仍在 api_key_custom，
                        // 会随新 URL 外送。按统一运行时复核撤销映射并清理插件
                        // 产物（空 URL/网关 base 仍交给 /apply-model 处理）。
                        await reconcileRelayMappingLocked(directories);
                    }
                } catch { /* fail-closed: mapping stays revoked */ }
            }
        }
        return result;
    } : null;
    const clearBinding = deps && typeof deps.clearBinding === 'function' ? deps.clearBinding : null;
    const refreshKeyRaw = deps && typeof deps.refreshKey === 'function' ? deps.refreshKey : null;
    const refreshKey = refreshKeyRaw ? async (directories, key, username, options) => {
        const result = await refreshKeyRaw(directories, key, username, options);
        // 判据与 normalizeRefreshResult 一致（true / {ok:true} 也算已写）。
        const normalized = normalizeRefreshResult(result);
        if (normalized.envelope && !normalized.conflict) {
            forgetLastCleanClearing(directories);
        }
        return result;
    } : null;
    // B3 Custom 源 key 写入只经 /apply-model（用户确认后）；缺省时该路由
    // fail-closed 返回 502 custom_source_write_failed。
    const writeCustomSourceKeyRaw = deps && typeof deps.writeCustomSourceKey === 'function'
        ? deps.writeCustomSourceKey
        : null;
    const writeCustomSourceKey = writeCustomSourceKeyRaw
        ? async (directories, key, options) => {
            const result = await writeCustomSourceKeyRaw(directories, key, options);
            // 适配器返回 {ok, conflict, customWritten, envelopeWritten}（旧适配器可能
            // 仍返回 boolean）：只要适配器报告写过信封（含幂等路径与回滚失败后的
            // partial）就作废旧结论；判据与 normalizeCustomWriteResult 一致。
            const normalized = normalizeCustomWriteResult(result);
            if (normalized.envelopeWritten === true) {
                forgetLastCleanClearing(directories);
            }
            return result;
        }
        : null;
    // 安全前置读（可选）：用户当前 settings.json 的 custom_url。缺省时不做
    // 来源校验（测试/旧装配）；生产装配由 secrets-binding 适配器提供。
    const readCustomUrl = deps && typeof deps.readCustomUrl === 'function'
        ? deps.readCustomUrl
        : null;
    // F11 运行时清理：UI 在预设切换/生成设置就绪时发现 custom_url 指向非网关域，
    // 调 /release-custom-key 清掉插件自有 Custom 条目（按信封归属）。
    const clearCustomSourceKey = deps && typeof deps.clearCustomSourceKey === 'function'
        ? deps.clearCustomSourceKey
        : null;
    // H3：Custom 同步自愈（refreshKey 刷新信封但 Custom 旧 key 同步失败 →
    // /status 每次探活重试）。缺省时无操作（仅内存标记，不影响其他路径）。
    const retryCustomSync = deps && typeof deps.retryCustomSync === 'function'
        ? deps.retryCustomSync
        : null;
    // G8：可选的详细读取状态（区分没有信封与读/解析失败）；缺省时 release 只
    // 能按 readBinding 的 null 当“无绑定”（向后兼容旧适配器/测试）。
    const readBindingState = deps && typeof deps.readBindingState === 'function'
        ? deps.readBindingState
        : null;
    // 惰性回填：给没有 auth_generation 的老信封补一个。缺省（旧适配器/测试）
    // 时摘要面按「代际为空不取数」处理，不阻塞其他面。
    const backfillAuthGenerationRaw = deps && typeof deps.backfillAuthGeneration === 'function'
        ? deps.backfillAuthGeneration
        : null;
    const backfillAuthGeneration = backfillAuthGenerationRaw
        ? async (directories, credential) => {
            const generation = await backfillAuthGenerationRaw(directories, credential);
            // 非空既可能是刚写盘，也可能是「已有代际、本次未写」。无法区分，
            // 一律作废旧结论：方向保守且无害（最多多一次 ownership 判定）。
            if (typeof generation === 'string' && generation !== '') {
                forgetLastCleanClearing(directories);
            }
            return generation;
        }
        : null;
    // W10：无信封时探测 Custom 命名空间是否仍有条目；缺省时 release 不能
    // 断言“已无归属”，按 read_failed 保守处理。
    const hasCustomSourceEntries = deps && typeof deps.hasCustomSourceEntries === 'function'
        ? deps.hasCustomSourceEntries
        : null;
    // 三协议发送（阶段 0/1）：settings 读取、归属分类、pending/凭据写入与清理协议。
    const readSettingsState = deps && typeof deps.readSettingsState === 'function'
        ? deps.readSettingsState
        : null;
    const clearRelayCustomUrl = deps && typeof deps.clearRelayCustomUrl === 'function'
        ? deps.clearRelayCustomUrl
        : null;
    const prepareRelayOwnership = deps && typeof deps.prepareRelayOwnership === 'function'
        ? deps.prepareRelayOwnership
        : null;
    const writeRelayCredential = deps && typeof deps.writeRelayCredential === 'function'
        ? deps.writeRelayCredential
        : null;
    const classifyCustomPreState = deps && typeof deps.classifyCustomPreState === 'function'
        ? deps.classifyCustomPreState
        : null;
    const cleanupPluginArtifacts = deps && typeof deps.cleanupPluginArtifacts === 'function'
        ? deps.cleanupPluginArtifacts
        : null;
    const releasePluginArtifacts = deps && typeof deps.releasePluginArtifacts === 'function'
        ? deps.releasePluginArtifacts
        : null;
    const clearRelayPendingOwnership = deps && typeof deps.clearRelayPendingOwnership === 'function'
        ? deps.clearRelayPendingOwnership
        : null;
    const recordReleasedAttempt = deps && typeof deps.recordReleasedAttempt === 'function'
        ? deps.recordReleasedAttempt
        : null;
    const inspectRelayActive = deps && typeof deps.inspectRelayActive === 'function'
        ? deps.inspectRelayActive
        : null;
    if (!Number.isInteger(relaySyncRateLimitPerMinute) || relaySyncRateLimitPerMinute <= 0) {
        throw new TypeError('relaySyncRateLimitPerMinute must be a positive integer');
    }

    if (typeof readBinding !== 'function') {
        throw new TypeError('createCore requires readBinding(directories)');
    }
    if (typeof fetchImpl !== 'function') {
        throw new TypeError('createCore requires a fetch implementation');
    }
    if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs <= 0) {
        throw new TypeError('connectTimeoutMs must be a positive integer');
    }
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
        throw new TypeError('maxBytes must be a positive integer');
    }
    if (!Number.isInteger(planRateLimitPerMinute) || planRateLimitPerMinute <= 0) {
        throw new TypeError('planRateLimitPerMinute must be a positive integer');
    }
    if (!Number.isInteger(memoryChatRateLimitPerMinute) || memoryChatRateLimitPerMinute <= 0) {
        throw new TypeError('memoryChatRateLimitPerMinute must be a positive integer');
    }
    if (!Number.isInteger(memoryCountRateLimitPerMinute) || memoryCountRateLimitPerMinute <= 0) {
        throw new TypeError('memoryCountRateLimitPerMinute must be a positive integer');
    }
    if (!Number.isInteger(memoryMetadataRateLimitPerMinute) || memoryMetadataRateLimitPerMinute <= 0) {
        throw new TypeError('memoryMetadataRateLimitPerMinute must be a positive integer');
    }
    if (!Number.isInteger(queryRateLimitPerMinute) || queryRateLimitPerMinute <= 0) {
        throw new TypeError('queryRateLimitPerMinute must be a positive integer');
    }
    if (!Number.isInteger(releaseRateLimitPerMinute) || releaseRateLimitPerMinute <= 0) {
        throw new TypeError('releaseRateLimitPerMinute must be a positive integer');
    }
    if (!Number.isInteger(applyModelRateLimitPerMinute) || applyModelRateLimitPerMinute <= 0) {
        throw new TypeError('applyModelRateLimitPerMinute must be a positive integer');
    }
    if (!Number.isInteger(loginProbeIntervalMs) || loginProbeIntervalMs < 0) {
        throw new TypeError('loginProbeIntervalMs must be a non-negative integer');
    }
    if (typeof now !== 'function') {
        throw new TypeError('now must be a function returning epoch milliseconds');
    }
    const takePlanToken = createPlanRateLimiter(planRateLimitPerMinute, now, RATE_WINDOW_MS);
    const takeMemoryChatToken = createPlanRateLimiter(memoryChatRateLimitPerMinute, now, RATE_WINDOW_MS);
    const takeMemoryCountToken = createPlanRateLimiter(memoryCountRateLimitPerMinute, now, RATE_WINDOW_MS);
    const takeMemoryMetadataToken = createPlanRateLimiter(memoryMetadataRateLimitPerMinute, now, RATE_WINDOW_MS);
    const takeApplyToken = createPlanRateLimiter(applyModelRateLimitPerMinute, now, RATE_WINDOW_MS);
    const takeQueryToken = createQueryRateLimiter(queryRateLimitPerMinute, now, RATE_WINDOW_MS);
    const takeReleaseToken = createPlanRateLimiter(releaseRateLimitPerMinute, now, RATE_WINDOW_MS);
    const takeRelaySyncToken = createPlanRateLimiter(relaySyncRateLimitPerMinute, now, RATE_WINDOW_MS);

    // /memory/metadata 的聊天 JSONL header 适配器；缺省用真实文件系统实现，
    // 测试可注入同形适配器。
    let chatMetadataStore;
    if (deps && deps.chatMetadataStore !== undefined) {
        if (!deps.chatMetadataStore
            || typeof deps.chatMetadataStore.writeMetadata !== 'function') {
            throw new TypeError('chatMetadataStore must provide writeMetadata(directories, request)');
        }
        chatMetadataStore = deps.chatMetadataStore;
    } else {
        chatMetadataStore = createChatMetadataStore();
    }

    let gatewayClient = deps && deps.gatewayClient;
    if (gatewayClient) {
        if (typeof gatewayClient.startConnect !== 'function'
            || typeof gatewayClient.pollConnect !== 'function'
            || typeof gatewayClient.logout !== 'function'
            || typeof gatewayClient.fetchKeys !== 'function'
            || typeof gatewayClient.fetchMeKey !== 'function'
            || typeof gatewayClient.fetchModels !== 'function'
            || typeof gatewayClient.fetchBalance !== 'function') {
            throw new TypeError('gatewayClient must provide startConnect, pollConnect, logout, fetchKeys, fetchMeKey, fetchModels and fetchBalance');
        }
    } else {
        gatewayClient = createGatewayClient({ fetchImpl, timeoutMs: connectTimeoutMs });
    }

    // 连接会话内存表（键＝directories.root）：polling_secret 是取件凭据，只存
    // 内存、绝不出服务端（不进任何响应/日志）；单槽复用存活请求；15 分钟 TTL
    // 惰性清理。approved 后若密钥库写失败，approved 取件暂存在会话里供后续
    // status 重试写入（不重新 poll、不重新授权）。
    const connectSessions = new Map();
    const connectStarting = new Map();
    // 连接请求失效（poll 404 / 取消 / 过期 / logout / 登录失效）：清会话后
    // 保留短时标记，供后续 /status 与 /connect/status 如实显示 invalid。
    const connectInvalid = new Map();
    // 在途竞态世代（S3）：logout 与查询面 401 清理时 +1。异步 startConnect
    // 返回后、approved 写库前、refreshKey 写前都比对，世代变了就丢弃结果，
    // 防止慢请求把已退出/已失效的登录重新写回。
    const epochs = new Map();
    // root → 最近一次 /apply-model prepare 成功的时间（仅内存），用于区分
    // 正在 prepare→persist→/relay-sync 流程中的 pending 与真正的 stale pending。
    const relayPrepareAt = new Map();
    // 最近一次非 chat prepare 的客户端操作令牌（root → opaque id）。UI 清理
    // 时携带该令牌，服务端据此判断本次接入是否已被后续同目标接入取代，避免
    // 旧标签页的 force release 删除新写入的 relay credential / chat key。
    const relayAttemptByRoot = new Map();
    // 请求进入 /apply-model 时的单调序号：用于拒绝“更早进入但更晚到达锁”的
    // 迟到 attempt 覆盖较新接入，同时允许完成后新发起的更高序号接入。
    const applyRequestSeqByRoot = new Map();
    const relayAttemptSeqByRoot = new Map();
    // 无条件 release 的请求序号屏障：释放时记录当时已发出的最大 apply 序号，
    // 拒绝在此之前已进入但尚未拿到 root 锁的迟到 /apply-model。
    const unconditionalReleaseBarrierByRoot = new Map();
    // 已被成功 release 的 attempt_id 墓碑（root → 有界列表）：即使该 id 尚未
    // 登记为当前接入（请求在等锁/响应超时后才到），后续 /apply-model 也必须
    // 拒绝，不能让它重新写入 pending/key。
    const releasedRelayAttempts = new Map();
    const MAX_RELEASED_ATTEMPTS = 32;
    function rememberReleasedRelayAttempt(root, attemptId) {
        if (typeof root !== 'string' || typeof attemptId !== 'string') return;
        let list = releasedRelayAttempts.get(root);
        if (!list) {
            list = [];
            releasedRelayAttempts.set(root, list);
        }
        if (list.includes(attemptId)) return;
        list.push(attemptId);
        if (list.length > MAX_RELEASED_ATTEMPTS) list.shift();
    }
    function isReleasedRelayAttempt(root, attemptId) {
        const list = releasedRelayAttempts.get(root);
        return Array.isArray(list) && list.includes(attemptId);
    }
    async function persistReleasedAttempt(directories, attemptId) {
        if (typeof recordReleasedAttempt !== 'function') return true;
        try {
            const result = await recordReleasedAttempt(directories, attemptId);
            // 无信封时适配器返回 persisted:false：墓碑没有真正落盘，不能按
            // 持久化成功处理（重启后无法拒绝同一 attempt 重放）。
            return !!(result && result.ok === true && result.persisted !== false);
        } catch {
            return false;
        }
    }
    // 已知接入被取代/作废但不确定后续令牌时写入的哨兵：旧 attempt_id 清理
    // 必须按 superseded 跳过，不能因“映射里没有该令牌”误判为进程重启后的未知接入。
    const SUPERSEDED_ATTEMPT = Symbol('superseded-attempt');
    // 机会式登录探活（S10）：root → 上次成功探活时间；in-flight 防重复。
    const loginProbeAt = new Map();
    const loginProbeInFlight = new Set();
    // G9：每 root 的写串行锁。所有适配器变更（approved 写库、refreshKey、
    // apply-model、clearBinding）都排队执行，避免并发交错产生半写状态。
    const rootLocks = new Map();

    // 每 root 的「logout 进行中」计数。代际比对挡不住 logout 窗口：logout 一开始
    // 就 bump epoch，之后新发起的请求取到的快照已是 e+1，持久代际没变、失效标记
    // 还可能被成功路径清掉——同代际比对会放行。用计数而非布尔，是因为同一 root
    // 允许并发两次 logout：若先完成的那次把布尔清掉，另一个仍在等远端撤销时
    // 新摘要就会被放行。只减自己那一份。
    const logoutInFlight = new Map();
    // 连接在途时到达的「凭据失效」不能当场执行：重新授权期间网关在签发新
    // 凭据的同一步就撤销旧凭据，那条 401 是预期内的。但也不能直接丢掉——若
    // 这笔连接最终没换成绑定（用户取消、poll 404、写库耗尽），这条失效就是
    // 真的，必须在连接收尾时补判。按 root 记一条待复核凭据。
    const deferredInvalidation = new Map();
    // 在途结算：同一 root 的并发调用共享它，见 settleDeferredInvalidation。
    const deferredSettling = new Map();
    // 在途的登录失效清理（每个 root 一条 promise）。logout 若在清理进行中开始，
    // 它取锁后看到的会是已经清空的信封，判不出 Custom 归属，向 UI 报
    // custom_cleared=false（UI 随即强清用户自配的第三方 URL/模型）。logout 先等
    // 这条 promise 落定，再决定清理与归属。
    const invalidationClearing = new Map();
    // 最近一次已确认清干净的清理结论（每 root 一条）。信封清空后 clearBinding
    // 失去 Custom 归属依据，会把剩下的用户自有条目判成 uncertain，logout 随之
    // 报 custom_cleared=false，UI 就强清用户自己的 Custom URL/模型。锁内若读到
    // 信封已空、且同 root 刚刚确认清干净，直接复用该结论：没有待清的东西。
    const lastCleanClearing = new Map();

    // 信封被（重新）写入时调用：旧结论只对旧绑定成立，必须丢掉。
    function forgetLastCleanClearing(directories) {
        if (directories && typeof directories.root === 'string') {
            lastCleanClearing.delete(directories.root);
        }
    }

    function beginLogout(root) {
        logoutInFlight.set(root, (logoutInFlight.get(root) || 0) + 1);
    }

    function endLogout(root) {
        const next = (logoutInFlight.get(root) || 0) - 1;
        if (next <= 0) logoutInFlight.delete(root);
        else logoutInFlight.set(root, next);
    }

    function isLogoutInFlight(root) {
        return (logoutInFlight.get(root) || 0) > 0;
    }

    function epochFor(root) {
        return epochs.get(root) || 0;
    }

    function bumpEpoch(root) {
        epochs.set(root, epochFor(root) + 1);
    }

    // 串行执行 task；前一个任务的失败/异常不阻塞后续任务。锁表只在最后一个
    // 排队任务完成后清理该 root 的条目。
    function withRootLock(root, task) {
        const tail = rootLocks.get(root) || Promise.resolve();
        const run = tail.then(() => task());
        const guard = run.then(() => undefined, () => undefined);
        rootLocks.set(root, guard);
        guard.then(() => {
            if (rootLocks.get(root) === guard) rootLocks.delete(root);
        });
        return run;
    }

    function connectSessionFor(root) {
        const session = connectSessions.get(root);
        if (!session) return null;
        if (now() >= session.expiresAtMs) {
            // 过期会话里已取到但未落盘的 approved 凭据同样撤销，别留孤儿。
            // 正在写库的会话不能在这里撤销（可能已写入）也不能删：写流程还在
            // 用这个 session，删掉会断掉失败时的重试/撤销收口。打标记，等
            // writeApprovedFor 落定后由它撤销（未写成）或清理（已写成）。
            if (session.writeInFlight) {
                session.expiredPendingRevoke = true;
                return null;
            }
            if (session.approved) {
                revokeAbandonedCredential(session.approved.loginCredential);
                session.approved = null;
            }
            connectSessions.delete(root);
            // 会话自然过期也是一次「连接没收尾」，但那笔失败判定推迟到本次
            // 调用者收尾时做（`/connect` 与 `/connect/status` 的 finally 都调
            // settle）。**不能在这里同步结算**：过期清理往往正是被下一笔
            // `POST /connect` 触发的，抢在它之前清信封会推进 epoch，让紧接着
            // 的上游成功响应被判 409。
            return null;
        }
        return session;
    }

    // F4：失效标记带 reason。login_invalidated（登录失效，长期）会让 /status
    // 报 invalid；connect_request_* / authorization_write_failed（连接请求层面的
    // 失效，短时）只影响 /connect/status 与连接面板，不压过有效信封。
    function connectInvalidFor(root) {
        const marker = connectInvalid.get(root);
        if (!marker) return null;
        if (now() >= marker.untilMs) {
            connectInvalid.delete(root);
            return null;
        }
        return marker;
    }

    function markConnectInvalid(root, untilMs, reason, localCleared, customCleared) {
        const existing = connectInvalid.get(root);
        // H10：login_invalidated 是最高优先级标记，只能由 approved 写库成功
        // 或 logout 完整清理成功清除；连接请求层面的失效（poll 404 / 取消 /
        // 过期 / 授权写库重试耗尽）不得把它降级覆盖。
        if (existing && existing.reason === LOGIN_INVALID_REASON) {
            // W10：后续清理确认成功可把 true 粘上去；显式的不确定/失败
            // （false）必须能把旧的 true 降级，避免 /status 继续宣称已清。
            if (localCleared === true) existing.localCleared = true;
            if (customCleared === true) existing.customCleared = true;
            else if (customCleared === false) existing.customCleared = false;
            return;
        }
        const until = typeof untilMs === 'number' ? untilMs : now() + CONNECT_TTL_MS;
        const markerReason = typeof reason === 'string' && reason.length > 0
            ? reason
            : CONNECT_INVALID_REASON;
        connectInvalid.set(root, {
            untilMs: until,
            reason: markerReason,
            // W10：分别记录信封与 Custom 清理结果。UI 只有在 Custom 清理
            // 确认成功或 URL 仍指向网关时才恢复/清空 Custom 设置；清理失败
            // 时强制清空 URL，绝不把残留 key 与新地址配对。
            localCleared: localCleared === true,
            customCleared: customCleared === true,
        });
    }

    // 绑定读取只接收本请求的 req.user.directories；读取失败/无值/形态不符
    // 一律按未连接拒绝（resolveBindingFor）或按未绑定展示（readBindingRecordFor）。
    // 结算路径要区分「读盘失败」与「确实没有信封」，用 readBindingRecordDetailed。
    async function readBindingRecordFor(directories) {
        const { record } = await readBindingRecordDetailed(directories);
        return record;
    }

    // 区分两种「读不到」的读取：读盘失败时把已知失效的记录放回去是对的，把一条
    // 已被 logout 清掉的记录放回去则会形成跨请求的反复重试。返回
    // { readFailed:true } 或 { record }（record 为 null 表示确实没有信封）。
    //
    // 必须走 readBindingState 而不是 readBinding：生产适配器把读取异常吞成
    // null（fail-closed），于是「读盘失败」与「确实没信封」在它那里长得一模
    // 一样。readBindingState 用 status 四态（ok/empty/invalid/error）把两者
    // 分开。没有注入该适配器时退回 readBinding，并把异常视为读盘失败。
    async function readBindingRecordDetailed(directories) {
        if (readBindingState) {
            let state = null;
            try {
                state = await readBindingState(directories);
            } catch {
                return { readFailed: true, record: null };
            }
            if (!state || typeof state !== 'object') return { readFailed: true, record: null };
            if (state.status === 'ok') return { readFailed: false, record: normalizeBindingRecord(state.record) };
            if (state.status === 'empty') return { readFailed: false, record: null };
            // invalid（信封损坏）与 error（读盘失败）都不能让已知失效消失，但
            // 「重试有没有意义」不同：error 是暂时的，放回记录下次再判；invalid
            // 是持久状态，放回只会让之后每次收尾都重试一条永远判不出来的记录。
            // 所以 invalid 按「读到了、但没有可用绑定」处理——不放回。
            if (state.status === 'invalid') return { readFailed: false, record: null };
            return { readFailed: true, record: null };
        }
        let raw = null;
        try {
            raw = await readBinding(directories);
        } catch {
            return { readFailed: true, record: null };
        }
        return { readFailed: false, record: normalizeBindingRecord(raw) };
    }

    // G4：login_invalidated 是强制拒绝标记。标记存在时 /plan、/apply-model 与
    // 查询面一律 409 not_connected，绝不使用残留信封 key（logout 本地清理失败
    // 或查询面 401 清理失败都可能留下残封信封）。/logout、/release-custom-key
    // 与 /status 不走本函数，仍可用（前者用于重试清理，后者如实展示 invalid）。
    async function resolveBindingRecordFor(directories) {
        const marker = connectInvalidFor(directories.root);
        if (marker !== null && marker.reason === LOGIN_INVALID_REASON) {
            throw loginInvalid();
        }
        const record = await readBindingRecordFor(directories);
        if (!record) {
            throw notConnected();
        }
        return record;
    }

    // ===== 三协议发送：settings 模式、协议面求值与 relay 状态辅助 =====

    // 生产装配始终注入 readSettingsState（不可读 fail-closed）；旧 core 单测只注入
    // readCustomUrl 或什么都不注入时保留旧口径，避免单测桩把 fail-closed 逻辑锁死。
    async function readSettingsCompat(directories) {
        if (readSettingsState) {
            try {
                const state = await readSettingsState(directories);
                if (!state || typeof state !== 'object') return { readable: false };
                return state;
            } catch {
                return { readable: false };
            }
        }
        if (readCustomUrl) {
            let value = null;
            try { value = await readCustomUrl(directories); } catch { value = null; }
            if (typeof value === 'string') {
                return {
                    readable: true, customUrl: value, customModel: '',
                    customPromptPostProcessing: 'NONE', postProcessingNone: true,
                    customInjectionEmpty: true,
                };
            }
            // 旧测试桩的 null（无法判定）按旧 fail-open 口径放行，仅限未注入
            // readSettingsState 的测试环境。
            return {
                readable: true, customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: '',
                customPromptPostProcessing: 'NONE', postProcessingNone: true,
                customInjectionEmpty: true, legacyUnknown: true,
            };
        }
        return {
            readable: true, customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: '',
            customPromptPostProcessing: 'NONE', postProcessingNone: true,
            customInjectionEmpty: true, legacyUnknown: true,
        };
    }

    function relayUsableFaces() {
        if (!relayRuntime) return [];
        try {
            if (relayRuntime.isListening() !== true) return [];
            const faces = relayRuntime.getUsableFaces();
            if (!Array.isArray(faces)) return [];
            return faces.filter((face) => face === 'anthropic' || face === 'responses');
        } catch {
            return [];
        }
    }

    async function relaySecretStateOk(directories, record, settings) {
        const ownership = record && record.relayOwnership;
        if (!ownership) return true;
        const customUrl = settings && typeof settings.customUrl === 'string'
            ? settings.customUrl
            : '';
        if (ownership.active && ownership.baseUrl && customUrl === ownership.baseUrl) {
            if (typeof inspectRelayActive !== 'function') return false;
            try {
                const checked = await inspectRelayActive(directories, ownership.active);
                return !!(checked && checked.ok === true && checked.consistent === true);
            } catch {
                return false;
            }
        }
        if (ownership.pending && ownership.pending.targetBaseUrl
            && customUrl === ownership.pending.targetBaseUrl) {
            if (typeof classifyCustomPreState !== 'function') return false;
            try {
                const pre = await classifyCustomPreState(directories, record);
                return !!(pre && pre.ok === true
                    && (pre.state === 'empty' || pre.state === 'plugin'));
            } catch {
                return false;
            }
        }
        return true;
    }

    // 同面同目标轮换在最终信封写/读回失败时可能留下 active 旧指纹 +
    // pending.new_fingerprint，而 api_key_custom 已换成新凭据。该 pending
    // 凭据是可重试/启动恢复的中间态，运行时复核不得按“旧 active 漂移”
    // 清理插件条目与归属；仅撤销旧内存映射并保留 pending 供重试。
    async function relayPendingCredentialCommitted(directories, record, settings) {
        const ownership = record && record.relayOwnership;
        const pending = ownership && ownership.pending ? ownership.pending : null;
        if (!pending || !pending.newFingerprint
            || typeof pending.targetBaseUrl !== 'string') {
            return false;
        }
        const customUrl = settings && typeof settings.customUrl === 'string'
            ? settings.customUrl
            : '';
        if (customUrl !== pending.targetBaseUrl) return false;
        if (typeof inspectRelayActive !== 'function') return false;
        try {
            const checked = await inspectRelayActive(directories, pending.newFingerprint);
            return !!(checked && checked.ok === true && checked.consistent === true);
        } catch {
            return false;
        }
    }

    // 返回给浏览器的磁盘 settings 快照（不含凭据）：URL 带 userinfo/query/
    // fragment 时无法保证不含凭据，整组省略，由 UI 按未知漂移 fail-closed。
    function clientSettingsSnapshot(settings) {
        if (!settings || settings.readable !== true) return null;
        if (typeof settings.customUrl !== 'string'
            || typeof settings.customModel !== 'string') {
            return null;
        }
        const url = settings.customUrl;
        if (url !== '') {
            let parsed;
            try {
                parsed = new URL(url);
            } catch {
                return null;
            }
            if (parsed.username || parsed.password || parsed.search || parsed.hash) {
                return null;
            }
        }
        return {
            current_custom_url: url,
            current_custom_model: settings.customModel,
        };
    }

    async function relayStatusPayload(directories, record) {
        let baseUrl = RELAY_ORIGIN;
        if (relayRuntime) {
            try {
                const origin = relayRuntime.getOrigin();
                if (typeof origin === 'string' && origin.length > 0) baseUrl = origin;
            } catch { /* keep constant */ }
        }
        let faces = relayUsableFaces();
        if (faces.length > 0) {
            // 当前用户配置不满足非 chat 前置（不可读、自定义注入/后处理启用、
            // 第三方 URL）或 Custom 后置条件不成立（非插件条目/残留条目）时，
            // 不向 UI 广告任何可用 face。
            let settings = null;
            try { settings = await readSettingsCompat(directories); } catch { settings = null; }
            const url = settings && typeof settings.customUrl === 'string'
                ? settings.customUrl
                : null;
            // 插件自有配置允许空 URL、网关 base 或任一编译期 relay 目标：
            // 启动清理可能保留指向另一 relay 面的 URL 并清空归属，此时仍须
            // 允许用户重新 prepare/同步，而不是永久隐藏所有非 chat 面。
            const allowed = url !== null && (url === ''
                || url === GATEWAY_CUSTOM_BASE_URL
                || (record && (relayTargetUrls(record.relayOwnership).includes(url)
                    || (record.relayOwnership === null && isKnownRelayBaseUrl(url)))));
            if (!relayPreconditionsOk(settings) || !allowed) {
                faces = [];
            } else if (record) {
                let preOk = true;
                if (typeof classifyCustomPreState === 'function') {
                    try {
                        const pre = await classifyCustomPreState(directories, record);
                        preOk = !!(pre && pre.ok === true
                            && (pre.state === 'empty' || pre.state === 'plugin'));
                    } catch {
                        preOk = false;
                    }
                }
                if (!preOk || !(await relaySecretStateOk(directories, record, settings))) {
                    faces = [];
                }
            }
        }
        let listening = false;
        try {
            listening = !!(relayRuntime && relayRuntime.isListening() === true);
        } catch {
            listening = false;
        }
        return { base_url: baseUrl, faces, listening };
    }

    function revokeRelayRoot(root) {
        if (!relayRuntime) return;
        try { relayRuntime.revokeRoot(root); } catch { /* fail-closed elsewhere */ }
    }

    // 任何插件路由发现离开插件 relay 目标、settings 不可读/前置失效、Custom
    // 后置条件不成立或归属已变时立即撤销内存映射。锁内重读绑定与 settings，
    // 避免用旧快照误撤销并发 /relay-sync 刚激活的新映射。
    async function reconcileRelayMappingLocked(directories) {
        if (!relayRuntime) return;
        const root = directories.root;
        {
            let record = null;
            try {
                record = await readBindingRecordFor(directories);
            } catch {
                revokeRelayRoot(root);
                return;
            }
            if (!record) {
                revokeRelayRoot(root);
                return;
            }
            if (currentAttemptReleased(record)) {
                revokeRelayRoot(root);
                // 已释放 attempt 即使没有 relay_ownership（chat 接入）也要重试清理
                // 残留插件网关 key，避免它被 ST 发往之后配置的第三方 URL。
                if (typeof cleanupPluginArtifacts === 'function') {
                    try {
                        await cleanupPluginArtifacts(directories, record, {
                            clearUrl: true,
                            clearOwnership: true,
                        });
                    } catch { /* fail-closed: mapping already revoked */ }
                } else if (record.relayOwnership && typeof clearRelayCustomUrl === 'function') {
                    const targets = relayTargetUrls(record.relayOwnership);
                    if (targets.length > 0) {
                        try { await clearRelayCustomUrl(directories, targets); } catch { /* ignore */ }
                    }
                }
                return;
            }
            if (!record.relayOwnership) {
                revokeRelayRoot(root);
                return;
            }
            const ownership = record.relayOwnership;
            const targets = relayTargetUrls(ownership);
            if (targets.length === 0) {
                revokeRelayRoot(root);
                return;
            }
            let settings = null;
            try {
                settings = await readSettingsCompat(directories);
            } catch {
                revokeRelayRoot(root);
                return;
            }
            if (!relayPreconditionsOk(settings)
                || settings.readable !== true
                || typeof settings.customUrl !== 'string'
                || !targets.includes(settings.customUrl)) {
                const readable = settings && settings.readable === true;
                // 另一标签页刚切到另一个编译期 relay 目标（例如 responses →
                // anthropic）时，当前 ownership 属于另一面，但仍是插件本地目标，
                // 不是第三方漂移；保留 active 映射/凭据/归属，由 verifyMapping
                // 按 URL/face 精确匹配拒绝不匹配请求，等待 /relay-sync 正常轮换。
                if (readable && relayPreconditionsOk(settings)
                    && isKnownRelayBaseUrl(settings.customUrl)
                    && !targets.includes(settings.customUrl)) {
                    return;
                }
                revokeRelayRoot(root);
                // settings 不可读或已指向第三方 URL 时，旧 relay credential 仍留在
                // api_key_custom 就可能被 ST 发往新地址；按归属清理插件自有条目与
                // relay URL（用户自有条目保留）；清理失败保留归属待重试。
                // 空 URL / 网关 base / 其他编译期 relay 目标没有第三方外送风险，
                // 交给 /apply-model 的 stale pending / chat 切换逻辑或用户显式
                // 清理处理，避免抢先清掉需要按既有契约拒绝或恢复的 pending。
                const urlIsThirdParty = readable
                    && typeof settings.customUrl === 'string'
                    && settings.customUrl !== ''
                    && settings.customUrl !== GATEWAY_CUSTOM_BASE_URL
                    && !targets.includes(settings.customUrl)
                    && !isKnownRelayBaseUrl(settings.customUrl);
                if (readable && !urlIsThirdParty) return;
                if (typeof cleanupPluginArtifacts === 'function') {
                    try {
                        await cleanupPluginArtifacts(directories, record, {
                            clearUrl: true,
                            clearOwnership: true,
                        });
                    } catch { /* fail-closed: mapping already revoked */ }
                } else if (typeof clearRelayCustomUrl === 'function') {
                    try { await clearRelayCustomUrl(directories, targets); } catch { /* ignore */ }
                }
                return;
            }
            if (!(await relaySecretStateOk(directories, record, settings))) {
                revokeRelayRoot(root);
                if (await relayPendingCredentialCommitted(directories, record, settings)) {
                    return;
                }
                // 运行中发现非插件/残留 Custom 条目：撤销映射、清插件 relay URL
                // 并清理插件自有条目；用户自有条目保留。清理失败时保留归属供重试。
                if (typeof cleanupPluginArtifacts === 'function') {
                    try {
                        await cleanupPluginArtifacts(directories, record, {
                            clearUrl: true,
                            clearOwnership: true,
                        });
                    } catch { /* fail-closed: mapping already revoked */ }
                } else if (typeof clearRelayCustomUrl === 'function') {
                    try { await clearRelayCustomUrl(directories, targets); } catch { /* ignore */ }
                }
                return;
            }
            // 当前 settings URL 必须仍指向 active base：若已指向 pending 目标
            // （prepare 后、/relay-sync 前），旧 active 映射不得继续可用。
            if (!ownership.active || !ownership.baseUrl
                || settings.customUrl !== ownership.baseUrl) {
                revokeRelayRoot(root);
                return;
            }
            if (typeof relayRuntime.getMappingInfo === 'function') {
                const info = relayRuntime.getMappingInfo(root);
                if (info && ownership.active && (
                    info.tokenHash !== ownership.active
                    || info.face !== ownership.face
                    || info.baseUrl !== ownership.baseUrl
                    || info.loginCredential !== record.loginCredential
                    || info.authGeneration !== (record.authGeneration || '')
                )) {
                    revokeRelayRoot(root);
                }
            } else if (typeof relayRuntime.getMappingFingerprint === 'function') {
                const fp = relayRuntime.getMappingFingerprint(root);
                if (fp !== null && ownership.active && fp !== ownership.active) {
                    revokeRelayRoot(root);
                }
            }
        }
    }

    async function reconcileRelayMapping(directories) {
        if (!relayRuntime) return;
        await withRootLock(directories.root, () => reconcileRelayMappingLocked(directories));
    }

    // 同账号同 key 重连或旧信封回填 auth_generation 后，按指纹恢复/刷新本进程
    // 已铸出的内存映射（不重新写入或暴露 raw credential）。调用方仍需自行做
    // 失败后的 fail-closed 处理；这里只返回是否恢复成功。
    async function reactivateRelayMappingFromRecord(directories, record) {
        if (!relayRuntime || !record || !record.relayOwnership) return false;
        if (currentAttemptReleased(record)) return false;
        const ownership = record.relayOwnership;
        if (!ownership.active || !ownership.face || !ownership.baseUrl) return false;
        if (typeof relayRuntime.activateByHash !== 'function'
            || typeof inspectRelayActive !== 'function') return false;
        try {
            const settings = await readSettingsCompat(directories);
            const checked = await inspectRelayActive(directories, ownership.active);
            const consistent = !!(checked && checked.ok === true && checked.consistent === true);
            if (!relayPreconditionsOk(settings)
                || settings.customUrl !== ownership.baseUrl
                || !consistent) {
                return false;
            }
            return relayRuntime.activateByHash({
                directories,
                tokenHash: ownership.active,
                face: ownership.face,
                baseUrl: ownership.baseUrl,
                loginCredential: record.loginCredential,
                authGeneration: record.authGeneration || '',
            }) === true;
        } catch {
            return false;
        }
    }

    function chooseFaceForModel(modelItem, usableFaces) {
        if (!modelItem || !Array.isArray(modelItem.protocol_faces)) return null;
        const faces = modelItem.protocol_faces;
        if (faces.includes('chat')) return 'chat';
        for (const face of ['responses', 'anthropic']) {
            if (faces.includes(face) && usableFaces.includes(face)) return face;
        }
        return null;
    }

    // 模型目录查询 401 = 登录凭据失效。调用方都已持有 root 锁：在锁内复核
    // epoch/logout/在途连接后决定当场清理或登记延迟失效（与查询面 401 同口径），
    // 不能让 401 只回 409 而 /status 仍显示 authorized。
    async function handleModelCatalogUnauthorizedLocked(directories, credential, startEpoch) {
        const root = directories.root;
        if (epochFor(root) !== startEpoch || isLogoutInFlight(root)) return 'conflict';
        if (connectSessionFor(root) !== null || connectStarting.has(root)) {
            deferredInvalidation.set(root, credential);
            return 'conflict';
        }
        const outcome = await invalidateLoginLocked(directories, credential, startEpoch);
        if (outcome === 'read_failed' && epochFor(root) === startEpoch
            && !deferredInvalidation.has(root)) {
            deferredInvalidation.set(root, credential);
        }
        return outcome;
    }

    async function fetchModelForSelection(record, model) {
        let payload;
        try {
            payload = await gatewayClient.fetchModels(record.loginCredential);
        } catch (error) {
            if (error && error.unauthorized === true) {
                return { unauthorized: true, item: null };
            }
            throw upstreamUnavailable();
        }
        if (!payload || !Array.isArray(payload.items)) throw upstreamUnavailable();
        const item = payload.items.find((entry) => entry && entry.name === model);
        return { unauthorized: false, item: item || null };
    }

    function relayPreconditionsOk(settings) {
        return settingsPreconditionsOk(settings);
    }

    // 非 chat prepare 检测到 settings 漂移时，若仍有插件 relay 归属且 URL 已
    // 指向第三方或 settings 不可读，旧 active relay credential 留在
    // api_key_custom 就可能被 ST 发往新地址；必须像运行时复核一样立即按归属
    // 清理插件自有条目、relay URL 与归属（不碰第三方 URL/用户自有条目）。
    function relaySettingsDriftNeedsCleanup(record, settings) {
        if (!record || !record.relayOwnership) return false;
        const readable = !!(settings && settings.readable === true);
        if (!readable) return true;
        const url = settings.customUrl;
        if (typeof url !== 'string' || url === '') return false;
        if (url === GATEWAY_CUSTOM_BASE_URL) return false;
        if (isKnownRelayBaseUrl(url)) return false;
        if (relayTargetUrls(record.relayOwnership).includes(url)) return false;
        return true;
    }

    async function cleanupRelayDriftArtifacts(directories, record, settings) {
        if (!relaySettingsDriftNeedsCleanup(record, settings)) {
            return { needed: false, ok: true, cleaned: false };
        }
        const root = directories.root;
        revokeRelayRoot(root);
        if (typeof cleanupPluginArtifacts !== 'function') {
            return { needed: true, ok: false, cleaned: false };
        }
        try {
            const result = await cleanupPluginArtifacts(directories, record, {
                clearUrl: true,
                clearOwnership: true,
            });
            if (result && result.ok === true) {
                relayAttemptByRoot.set(root, SUPERSEDED_ATTEMPT);
                relayPrepareAt.delete(root);
                return { needed: true, ok: true, cleaned: true };
            }
        } catch { /* fail-closed */ }
        return { needed: true, ok: false, cleaned: false };
    }

    function relayChatModeOk(settings, record) {
        return settings && settings.readable === true
            && (!record || record.relayOwnership === null || record.relayOwnership === undefined)
            && settings.customUrl === GATEWAY_CUSTOM_BASE_URL;
    }

    async function handleRelayKeyRefresh(directories, loginCredential) {
        if (!refreshKey) return;
        const root = directories.root;
        const startEpoch = epochFor(root);
        let refreshed;
        try {
            refreshed = await gatewayClient.fetchMeKey(loginCredential);
        } catch (error) {
            if (error && error.unauthorized === true) {
                try {
                    await withRootLock(root, async () => {
                        if (epochFor(root) !== startEpoch || isLogoutInFlight(root)) return;
                        if (connectSessionFor(root) !== null || connectStarting.has(root)) {
                            deferredInvalidation.set(root, loginCredential);
                            return;
                        }
                        const outcome = await invalidateLoginLocked(
                            directories, loginCredential, startEpoch,
                        );
                        if (outcome === 'read_failed' && epochFor(root) === startEpoch
                            && !deferredInvalidation.has(root)) {
                            deferredInvalidation.set(root, loginCredential);
                        }
                    });
                } catch { /* fail-closed */ }
            }
            return;
        }
        if (epochFor(root) !== startEpoch) return;
        let outcome = null;
        try {
            outcome = await refreshBindingLocked(
                directories,
                refreshed.key,
                refreshed.username,
                { expectedLoginCredential: loginCredential },
                startEpoch,
            );
        } catch { /* envelope remains unchanged; next request retries */ }
        if (epochFor(root) !== startEpoch || isLogoutInFlight(root)) return;
        try {
            await withRootLock(root, async () => {
                if (epochFor(root) !== startEpoch || isLogoutInFlight(root)) return;
                // relay 模式下 refreshKey 的 custom 恒为 false（不写 Custom），
                // 且可能在刷新期间发现 settings 已漂移或残留网关 key 清理失败。
                // 先按适配器复核 Custom 后置条件，仍未清干净就 fail-closed
                // 撤销映射；再走统一运行时复核，处理 URL 漂移与归属漂移。
                if (outcome && outcome.envelope && !outcome.conflict
                    && outcome.custom === false && retryCustomSync) {
                    let sync = null;
                    try { sync = await retryCustomSync(directories); } catch { sync = { pending: true }; }
                    if (sync && sync.pending === true) revokeRelayRoot(root);
                }
                await reconcileRelayMappingLocked(directories);
            });
        } catch { /* fail-closed: next route reconciles */ }
    }

    async function handleRelayLoginUnauthorized(directories, loginCredential) {
        const root = directories.root;
        const startEpoch = epochFor(root);
        if (epochFor(root) !== startEpoch || isLogoutInFlight(root)) return;
        try {
            await withRootLock(root, async () => {
                if (epochFor(root) !== startEpoch || isLogoutInFlight(root)) return;
                if (connectSessionFor(root) !== null || connectStarting.has(root)) {
                    deferredInvalidation.set(root, loginCredential);
                    return;
                }
                const outcome = await invalidateLoginLocked(
                    directories, loginCredential, startEpoch,
                );
                if (outcome === 'read_failed' && epochFor(root) === startEpoch
                    && !deferredInvalidation.has(root)) {
                    deferredInvalidation.set(root, loginCredential);
                }
            });
        } catch { /* fail-closed on next request */ }
    }

    // ===== B3 查询面（v1.35 plugin/me，Bearer 登录凭据）=====

    // 查询面 401（登录凭据失效）：仅在 401 对应的 credential 仍等于当前信封
    // login_credential 时才清本地（慢请求的旧凭据结果不得清掉新登录）；清理时
    // 世代 +1 并保留失效标记，让 /status 如实显示 invalid。清除失败也按登录
    // 失效返回，不把内部细节带给浏览器。返回是否真正执行了清理。
    // H7：整个“重读信封 → 复核 credential/epoch → 清理”都在 root 锁内执行；
    // 新 approved 写入（同样走锁）要么先完成（credential 已变 → 不清）要么
    // 排在清理之后，不会再出现“读到旧信封、清理时删掉新信封”的窗口。
    async function invalidateLogin(directories, credential) {
        const root = directories.root;
        const startEpoch = epochFor(root);
        return withRootLock(root, () => invalidateLoginLocked(directories, credential, startEpoch));
    }

    // 连接流程收尾时消费「被延迟的失效」：只有这笔连接没能换成绑定时才补判。
    // 成功换绑的路径已在 writeApprovedFor 里 delete 掉这条记录，所以走到这里
    // 还留着的，要么是失败收尾、要么是根本没走到写库。补判必须在锁内、并且
    // 重读当前信封确认凭据仍是当时那条（期间可能已有别的登录）。
    // 并发结算共用同一份 promise：第一笔取出记录后要等 root 锁与清理，此间
    // 第二笔 /connect 若只查「有没有待结算记录」就会以为无事可做，跳过等待、
    // 采到旧 epoch 再发上游请求——它根本不取这把锁，所以锁的串行化保护不到它。
    // 共用 promise 让后来的调用真的等到结算结束再采样。
    // 返回值只表达一件事：**本次之后这个 root 是否仍有一条未兑现的延迟失效**。
    // 调用方据此决定能不能用信封报 authorized——结算没能落地时，信封还是
    // 旧的，报 authorized 会让已打开的面板继续显示已授权。
    // attempt 限制单个调用内的接力轮数。每轮失败都会把记录放回，若读盘持续
    // 失败，等待者醒来又会接手下一轮：不设上限时，两笔请求会在彼此之间无限
    // 转手，谁都返回不了。到上限就如实回答「仍未兑现」，把重试留给下一次
    // 触发（每条失败路径本身都会重新登记记录）。
    async function settleDeferredInvalidation(directories, attempt = 0) {
        const root = directories.root;
        // 先看在途结算，再看有没有记录：记录在进锁前就被删掉，只按 has() 判断
        // 看不见并发。
        const pending = deferredSettling.get(root);
        if (pending) {
            await pending;
            // 等完还要再看两样：
            //  1. 新登记的记录——等待期间 401 入口可能又 set 了一条（它们看不
            //     到这次结算），只返回 has() 会把「刚登记、尚未处置」误报成已
            //     兑现，调用方随即用旧信封报 authorized。
            //  2. 另一个等待者已经启动的第二轮——它同步删掉了记录（has() 为
            //     false），若只看 has() 就会以为无事可做，采旧 epoch 发上游，
            //     第二轮清理 bump 之后那笔合法响应当场被判 409。
            if (deferredInvalidation.has(root) || deferredSettling.has(root)) {
                if (attempt >= SETTLE_MAX_ATTEMPTS) return true;
                return settleDeferredInvalidation(directories, attempt + 1);
            }
            return false;
        }
        if (!deferredInvalidation.has(root)) return false;
        const credential = deferredInvalidation.get(root);
        if (typeof credential !== 'string' || credential.length === 0) return false;
        // 还有另一笔连接在途：让那笔收尾时再判，避免误伤。
        if (connectSessionFor(root) !== null || connectStarting.has(root)) return true;
        // logout 在飞：清理归 logout 自己。抢在前面清会让 logout 看到空信封、
        // 判不出 Custom 归属，报 custom_cleared=false，UI 随即强清用户自配的
        // 第三方 URL/模型。记录留着，让 logout 的成功路径或下一次调用处置。
        if (isLogoutInFlight(root)) return true;
        // 结算开始时的世代。下面复读若发现世代已变，说明别的路径（logout、
        // 换绑、另一笔结算）已经处理过这个 root，这条记录不该再放回去。
        const settleEpoch = epochFor(root);
        deferredInvalidation.delete(root);
        // 记录先删再清：清理失败（读盘暂时不可用等）时不能把它留着——留着会让
        // 后续每次调用都重试一条已知失效，而 invalidateLoginLocked 在读取失败时
        // 返回 false 且不设标记，等于既没清也没记。见下方失败恢复。
        const run = (async () => {
            // 进锁后再核一次 logout：排队期间 logout 可能已经开始，此时再清同样
            // 会让它看到空信封。epoch 也在锁内取——这里没有「请求发起时刻」的
            // 语义要保护，进锁前采样会因等锁期间的变化被判过期、让失效白丢。
            const cleared = await withRootLock(root, () => {
                if (isLogoutInFlight(root)) return false;
                return invalidateLoginLocked(directories, credential, epochFor(root));
            });
            // 锁内复读失败：这条失效没被处理，但也不能就此丢掉。直接放回去，
            // 不依赖下面的「再读一次判凭据」——那一次同样可能失败。
            if (cleared === 'read_failed') {
                if (!isLogoutInFlight(root) && !deferredInvalidation.has(root)) {
                    deferredInvalidation.set(root, credential);
                }
                return;
            }
            // 没能清掉时决定是否把记录放回去。判据是「绑定里是否仍是这条凭据」，
            // 但必须分清两种「读不到」：
            //   - 读盘失败：状态未知，放回去让下一次收尾再判。否则这条已知失效
            //     会凭空消失，/status 会一直把已撤销的凭据报成 authorized。
            //   - 确实没有信封：这条记录已经被某条清空路径作废（logout 成功、
            //     换绑），放回去只会让后续每次收尾都重试一条不该存在的记录。
            if (cleared !== true) {
                // logout 在飞时清理归它，不得把记录放回去。
                if (isLogoutInFlight(root)) return;
                const { readFailed, record: current } = await readBindingRecordDetailed(directories);
                // 读盘是最后一次 await：这次等待里 logout 可能已经跑完并清掉了
                // 信封（上面那次检查看不穿它）。这里只看 epoch：logout 的
                // beginLogout 与 bumpEpoch 在同一个同步回合执行，所以「logout
                // 在飞」必然蕴含「epoch 已变」，再查计数器是冗余的。摆脱这一点
                // 需要对照两个状态的产生顺序，不能只读代码想象。
                if (epochFor(root) !== settleEpoch) return;
                if (readFailed) {
                    if (!deferredInvalidation.has(root)) {
                        deferredInvalidation.set(root, credential);
                    }
                    return;
                }
                if (current && current.loginCredential === credential
                    && !deferredInvalidation.has(root)) {
                    deferredInvalidation.set(root, credential);
                }
            }
        })();
        deferredSettling.set(root, run);
        try {
            await run;
        } finally {
            if (deferredSettling.get(root) === run) deferredSettling.delete(root);
        }
        // 与本次共用同一份 promise 的等待者，其 continuation 排在本次之后
        // （标准 reaction FIFO）。它们醒来看到刚被放回的记录，会接手下一轮并
        // 把 deferredSettling 重新填上。若在这里直接返回，调用方立刻采样
        // epoch 去发上游请求，下一轮清理 bump 之后那笔合法响应被判 409——
        // 发起者和等待者必须都确认「没有正在接手的结算」。
        // 让一个 microtask 再判：接手者已排在我们前面启动完毕。只在这里等，
        // 不在失败时自己重起新一轮——持续读盘失败会把记录每轮放回，自起重试
        // 会变成单个请求里的无界循环（接力轮数由上面的 attempt 上限封顶）。
        await Promise.resolve();
        if (deferredSettling.has(root)) {
            if (attempt >= SETTLE_MAX_ATTEMPTS) return true;
            return settleDeferredInvalidation(directories, attempt + 1);
        }
        // 结算后仍留着记录＝这条失效没兑现（被在途连接挡住、logout 在飞、
        // 读盘失败、或清理失败后放回），调用方不得据旧信封报 authorized。
        return deferredInvalidation.has(root);
    }

    // 无锁清理体：调用方必须已持有该 root 的锁。withRootLock 不可重入，摘要
    // 路径在锁内复核后要清登录失效时只能调这个——直接调 invalidateLogin 会在
    // 自己持有的锁上永久排队。
    async function invalidateLoginLocked(directories, credential, startEpoch) {
        const root = directories.root;
        if (epochFor(root) !== startEpoch) return false;
        // 三态而不是「记录或 null」：读盘失败与「确实没有这条凭据」是两回事。
        // 前者说明这次 401 无法判定，丢掉它会让读盘恢复后 /status 又把一条
        // 刚刚收到 401 的绑定报成 authorized——用户看到「已授权」而凭据已废。
        const { readFailed, record: current } = await readBindingRecordDetailed(directories);
        if (readFailed) return 'read_failed';
        if (!current || typeof current.loginCredential !== 'string'
            || current.loginCredential !== credential) {
            return false;
        }
        // 读取期间 logout 可能已 bump 世代（logout 在取锁前同步 +1）。
        if (epochFor(root) !== startEpoch) return false;
        bumpEpoch(root);
        revokeRelayRoot(root);
        relayAttemptByRoot.set(root, SUPERSEDED_ATTEMPT);
        let localCleared = false;
        let customCleared = false;
        if (clearBinding) {
            // 把「这次清理的结果」发布出去，而不只是「它结束了」：logout 若在
            // 这段异步清理期间开始，光等它落定还不够——logout 随后会自己再清
            // 一次已经空了的信封，照样判不出 Custom 归属，向 UI 报
            // custom_cleared=false，UI 随即强清用户自配的第三方 URL/模型。
            // 复用这次的结果才能如实回答。
            let done;
            const clearing = new Promise((resolve) => { done = resolve; });
            invalidationClearing.set(root, clearing);
            let outcome = null;
            try {
                // 已在锁内，直接调用（不可再次 withRootLock，否则自锁）。
                outcome = normalizeClearResult(await clearBinding(directories));
                localCleared = outcome.envelope && outcome.custom;
                customCleared = outcome.custom && !outcome.customUncertain;
            } catch {
                // best effort：清失败不改变对外语义；失效标记仍由下面设置，
                // 残留信封在 /status 中显示 invalid（fail-closed）。
                outcome = null;
            } finally {
                done(outcome);
                if (invalidationClearing.get(root) === clearing) {
                    invalidationClearing.delete(root);
                }
            }
            // 记住已确认清干净的结论：随后开始的 logout 面对空信封时可复用，
            // 不必对着用户自有条目重判归属。失败则作废旧结论（保守）。
            if (outcome && outcome.envelope && outcome.custom && !outcome.customUncertain) {
                lastCleanClearing.set(root, outcome);
            } else {
                lastCleanClearing.delete(root);
            }
        }
        // 登录失效清理同样要撤销该会话里未落盘的 approved 凭据（它可能刚签发）。
        const invalidatedSession = connectSessions.get(root) || null;
        if (invalidatedSession && invalidatedSession.approved) {
            revokeAbandonedCredential(invalidatedSession.approved.loginCredential);
            invalidatedSession.approved = null;
        }
        connectSessions.delete(root);
        connectStarting.delete(root);
        // 失效标记不随 15 分钟连接 TTL 消失：否则清理失败留下的残留信封会在
        // TTL 后重新显示 authorized。新 approved 写入（F3/F4）才清除它。
        markConnectInvalid(
            root,
            Number.POSITIVE_INFINITY,
            LOGIN_INVALID_REASON,
            localCleared,
            customCleared,
        );
        loginProbeAt.delete(root);
        return true;
    }

    // G9：刷新信封 + Custom 联动是适配器变更，必须串行；锁内重读当前信封，
    // 写后复核 login_credential 与 key。返回归一化结果；任何不一致按 conflict。
    async function refreshBindingLocked(directories, key, username, options, expectedEpoch) {
        const expected = options && typeof options.expectedLoginCredential === 'string'
            ? options.expectedLoginCredential
            : null;
        const root = directories.root;
        return withRootLock(root, async () => {
            if (typeof expectedEpoch === 'number' && !Number.isNaN(expectedEpoch)
                && epochFor(root) !== expectedEpoch) {
                return { envelope: false, custom: false, conflict: true };
            }
            const current = await readBindingRecordFor(directories);
            if (!current || typeof current.loginCredential !== 'string'
                || (expected !== null && current.loginCredential !== expected)) {
                return { envelope: false, custom: false, conflict: true };
            }
            if (!refreshKey) {
                return { envelope: false, custom: false, conflict: false };
            }
            let outcome;
            try {
                outcome = normalizeRefreshResult(await refreshKey(directories, key, username, options));
            } catch {
                return { envelope: false, custom: false, conflict: false };
            }
            if (outcome.conflict || !outcome.envelope) return outcome;
            // 写后复核 epoch/credential：期间新 approved 或 logout 不得被旧刷新
            // 覆盖成“成功”。
            if (typeof expectedEpoch === 'number' && !Number.isNaN(expectedEpoch)
                && epochFor(root) !== expectedEpoch) {
                return { envelope: false, custom: outcome.custom, conflict: true };
            }
            const after = await readBindingRecordFor(directories);
            if (!after || after.loginCredential !== current.loginCredential
                || after.key !== key) {
                return { envelope: false, custom: outcome.custom, conflict: true };
            }
            return outcome;
        });
    }

    // H3：/status 每次授权态探活都检查适配器的 Custom 同步待修复标记，重试
    // 把 Custom 活动值同步成当前信封 key（成功即清除）。fire-and-forget：
    // 不阻塞 /status 响应，异常吞掉；同一 root 同时只跑一次。经 root 锁与
    // approved 写库/refresh/apply/release 串行，避免旧信封 key 落在新账号后。
    const customSyncInFlight = new Set();
    function maybeRetryCustomSync(directories) {
        if (!retryCustomSync) return;
        const root = directories.root;
        if (customSyncInFlight.has(root)) return;
        customSyncInFlight.add(root);
        Promise.resolve()
            .then(() => withRootLock(root, () => retryCustomSync(directories)))
            .catch(() => undefined)
            .finally(() => {
                customSyncInFlight.delete(root);
            });
    }

    // S10/F9：授权态 /status 机会式探活。只在距上次成功探活超过阈值时异步
    // fetchMeKey：拿到当前 key 后与信封比对，不同 → refreshKey（保留
    // login_credential，刷新 custom_keys 并同步插件自有 Custom 活动值）；401
    // 按 S5 清理；网络/其他失败忽略（不阻塞响应、不影响 /status 当前结果）。
    // 同一 root 只跑一个探活。
    function maybeProbeLogin(directories, record) {
        if (!record || typeof record.loginCredential !== 'string'
            || record.loginCredential.length === 0) {
            return;
        }
        const root = directories.root;
        if (loginProbeInFlight.has(root)) return;
        const last = loginProbeAt.get(root);
        // 从未探活（启动）或距上次成功探活超过阈值 → 异步探活；阈值内不重复。
        if (last !== undefined && now() - last <= loginProbeIntervalMs) return;
        loginProbeInFlight.add(root);
        const probeEpoch = epochFor(root);
        Promise.resolve()
            .then(() => gatewayClient.fetchMeKey(record.loginCredential))
            .then(async (fresh) => {
                loginProbeAt.set(root, now());
                if (!fresh || typeof fresh.key !== 'string' || fresh.key === record.key) return;
                if (!refreshKey || epochFor(root) !== probeEpoch) return;
                let outcome;
                try {
                    outcome = await refreshBindingLocked(
                        directories,
                        fresh.key,
                        fresh.username,
                        { expectedLoginCredential: record.loginCredential },
                        probeEpoch,
                    );
                } catch {
                    return;
                }
                // 冲突/写失败都按 best-effort 忽略；下一次 /status 仍可用旧信封。
                if (!outcome.envelope || outcome.conflict) return;
                loginProbeAt.set(root, now());
            })
            .catch((error) => {
                if (error && error.unauthorized === true) {
                    // 与查询面 401 同一条纪律：连接在途时这条失效可能是「重新
                    // 授权撤旧凭据」的预期结果，当场清理会把紧接着落地的 approved
                    // 判成 epoch_changed 丢弃。登记为待复核，由连接收尾补判。
                    const rootNow = directories.root;
                    // logout 在飞时它自己会清盘；探活这条 401 属于退出流程，
                    // 当场清理会让 logout 对空信封重清，报 custom_cleared=false。
                    if (isLogoutInFlight(rootNow)) return undefined;
                    // 迟到的探活 401 不得覆盖当前凭据的有效记录：期间可能已经
                    // 重绑过，这条 401 属于更早的绑定。
                    if (epochFor(rootNow) !== probeEpoch) return undefined;
                    if (connectSessionFor(rootNow) !== null || connectStarting.has(rootNow)) {
                        deferredInvalidation.set(rootNow, record.loginCredential);
                        return undefined;
                    }
                    return invalidateLogin(directories, record.loginCredential)
                        .then((outcome) => {
                            if (outcome === 'read_failed'
                                && epochFor(rootNow) === probeEpoch
                                && !deferredInvalidation.has(rootNow)) {
                                // 复读暂时失败：这条失效不能丢，登记给下一次收尾
                                // 重判。期间重绑过就作废（这条 401 属于旧绑定）。
                                deferredInvalidation.set(rootNow, record.loginCredential);
                            }
                            return outcome;
                        });
                }
                return undefined;
            })
            .catch(() => {})
            .finally(() => {
                loginProbeInFlight.delete(root);
            });
    }

    // 查询面统一入口：req.user 缺失 401（planRequireDirectories）、GET 同源
    // 软闸、本地信封取 login_credential；无登录凭据 → 409 not_connected。
    async function queryAuth(req) {
        const directories = planRequireDirectories(req);
        assertSameOriginForGet(req);
        try { await reconcileRelayMapping(directories); } catch { /* best effort; relay rechecks */ }
        const record = await resolveBindingRecordFor(directories);
        if (typeof record.loginCredential !== 'string' || record.loginCredential.length === 0) {
            throw notConnected();
        }
        return { directories, record, credential: record.loginCredential };
    }

    // 查询面客户端错误 → 固定 HTTP 错误：形态不符 → 502 invalid_response，
    // 其他（网络/超时/上游 5xx）→ 502 upstream_unavailable；401 已在入口处理。
    function queryFailure(error) {
        if (error instanceof GatewayError) return error;
        if (error && error.invalidShape === true) return invalidResponse();
        return upstreamUnavailable();
    }

    // 查询面响应附带「读取这条数据时的账号代际」。凭据面本身只证明「谁在问」，
    // 数据属于服务端当时读到的那条绑定；多标签里另一标签完成重绑后，本标签
    // 仍以为自己处于旧授权态，会把新账号的 Key/模型/额度画在旧身份下。代际
    // 只加在对象形态的响应上、且空值不外发（老信封与老服务端兼容）。
    function tagQueryGeneration(payload, record) {
        if (!isPlainObject(payload)) return payload;
        const generation = record && typeof record.authGeneration === 'string'
            ? record.authGeneration
            : '';
        if (generation === '') return payload;
        return { ...payload, auth_generation: generation };
    }

    function makeQueryHandler(load, project) {
        return async function queryHandler(req, res) {
            let directories = null;
            let credential = null;
            // 取数前的世代：判定迟到的 401 是否仍属于本请求那条绑定用。
            let requestEpoch = 0;
            try {
                // F1：Host 闸先于身份与同源校验（所有路由一致）。
                assertAllowedHost(req, allowedHosts);
                const auth = await queryAuth(req);
                directories = auth.directories;
                credential = auth.credential;
                requestEpoch = epochFor(directories.root);
                takeQueryToken(directories.root, auth.credential);
                const result = await load(auth.credential);
                sendJson(res, 200, tagQueryGeneration(project(result), auth.record));
            } catch (error) {
                if (error && error.unauthorized === true && directories) {
                    // 只清与本次 401 凭据相同的当前信封；慢请求旧凭据不清新登录。
                    // 连接在途时延迟处置：那条 401 可能是重新授权撤旧凭据的预期
                    // 结果，当场清理会作废紧接着落地的 approved。登记待复核，
                    // 由连接收尾补判。
                    // 登记前先核 epoch：迟到的旧 401 不得覆盖当前凭据的有效记录。
                    const rootNow = directories.root;
                    // 401 的副作用放进锁内重判，口径与 account-summary 的 401 臂一致：
                    //  - logout 在飞：它自己会清盘，这里再清会撞上「信封已空、Custom
                    //    归属无法判断」，让 logout 报 custom_cleared=false。
                    //  - 世代已变：这条 401 属于已经不在的绑定，既不清理也不报登录
                    //    失效，否则 UI 会把 wasAuthorized 置假、随后又被 /status 翻回，
                    //    触发整批查询重发。
                    //  - 连接在途：那条 401 可能是重新授权撤旧凭据的预期结果，当场
                    //    清理会作废紧接着落地的 approved；登记待复核。
                    //  - 复读失败：无法判定归属，登记待结算。
                    const handled = await withRootLock(rootNow, async () => {
                        if (isLogoutInFlight(rootNow)) return 'conflict';
                        if (epochFor(rootNow) !== requestEpoch) return 'conflict';
                        if (connectSessionFor(rootNow) !== null || connectStarting.has(rootNow)) {
                            deferredInvalidation.set(rootNow, credential);
                            return 'conflict';
                        }
                        const outcome = await invalidateLoginLocked(directories, credential, requestEpoch);
                        if (outcome === 'read_failed') {
                            deferredInvalidation.set(rootNow, credential);
                            return 'conflict';
                        }
                        return outcome;
                    });
                    if (handled === 'conflict') {
                        // 冲突期间不报「登录已失效」：清理还没发生或已由对方完成，
                        // 报失效会让 UI 立刻清掉当前绑定并重拉。凭据对不上（false）
                        // 不属于冲突，沿用原来的 not_connected。
                        sendError(res, new GatewayError(409, 'binding_changed', MESSAGE_BINDING_CHANGED));
                        return;
                    }
                    sendError(res, loginInvalid());
                    return;
                }
                sendError(res, queryFailure(error));
            }
        };
    }

    // GET /keys：透传 {keys:[{id,name,masked,status}]}，不含明文 key。
    const keysHandler = makeQueryHandler(
        (credential) => gatewayClient.fetchKeys(credential),
        (result) => result,
    );

    // GET /models：查询面目录投影为既有 {items:[{name, protocol_faces, …}]}
    // 线形状（name＝上游 data[].id）；projectCatalog 再做一次白名单投影。
    const modelsHandler = makeQueryHandler(
        (credential) => gatewayClient.fetchModels(credential),
        (result) => projectCatalog(result),
    );

    // GET /balance：查询面快照（含 BILL-08 两必填字段）；H/K 缺失/非字符串由
    // gateway-client 拒绝 → 502 invalid_response；字符串形态但数值非法则原样
    // 转发，由 UI 降级为“未知”。两者都不显示为零。
    const balanceHandler = makeQueryHandler(
        (credential) => gatewayClient.fetchBalance(credential),
        (result) => result,
    );

    // GET /model-health：模型表现六键投影（gateway-client 已严格校验并丢弃
    // 网关多余字段）；响应由 makeQueryHandler 自动附可选 auth_generation。
    const modelHealthHandler = makeQueryHandler(
        (credential) => gatewayClient.fetchModelHealth(credential),
        (result) => result,
    );

    // GET /account-summary：十三键账户摘要 + 本次读取所用的代际。
    //
    // 这个处理器不能用 makeQueryHandler：它要保证「复核通过 → 发送响应」之间
    // 没有缝（重绑/logout 不得插进这段），而 makeQueryHandler 的发送在锁外。
    // 做法是网关 I/O 放锁外（慢、不该占锁），拿到结果后再取一次锁，在锁内
    // 重读绑定、复核代际与 logout 标记，并在同一把锁内 sendJson。
    //
    // 代际复核挡的是「同名账号重绑」：UI 记的是发起时的代际，重绑会铸新值，
    // 响应携带旧值即被丢弃。logout 标记挡的是另一个窗口——logout 一开始就
    // bump epoch 并清盘，持久代际不变，只能靠标记。
    //
    // 403/503 按 (status, code) 二元组透传，其余折叠 502：403 是「账号关系
    // 不可用」、503 是「额度服务暂不可用」，都该让 UI 显示各自的降级文案而不是
    // 一条笼统的「上游不可用」。故意不区分更细的成因——分开即成账号状态预言机。
    async function accountSummaryHandler(req, res) {
        let directories = null;
        let credential = null;
        let requestRecord = null;
        try {
            assertAllowedHost(req, allowedHosts);
            const auth = await queryAuth(req);
            directories = auth.directories;
            credential = auth.credential;
            requestRecord = auth.record;
            takeQueryToken(directories.root, auth.credential);
        } catch (error) {
            sendError(res, queryFailure(error));
            return;
        }

        const root = directories.root;
        // 前置快速拒绝：logout 已开始时连网关都不必问。取数后的锁内复核仍然
        // 保留——那个窗口是「取数期间才开始 logout」，挡在发响应那一步。
        if (isLogoutInFlight(root)) {
            sendError(res, new GatewayError(409, 'logout_in_flight', MESSAGE_LOGOUT_IN_FLIGHT));
            return;
        }
        // 请求侧快照：这份摘要是在「哪条绑定」下取得的。锁内复核要拿它与锁内
        // 重读的记录比对——只比 loginCredential 不够，同一账号重绑不会换凭据。
        const requestGeneration = requestRecord.authGeneration;
        // 进锁前采样世代：锁内读盘有 await（生产是微任务级，注入式适配器可以是
        // 真 I/O），这段时间里 logout 可能已经开始。锁内比对这个值就能发现。
        // 401 臂也复用这个值——不得在那里重新采样（见下）。
        const requestEpoch = epochFor(root);
        // 网关 I/O 在锁外：远端 5 秒超时不该占住这个 root 的写锁。
        let summary;
        try {
            summary = await gatewayClient.fetchAccountSummary(credential);
        } catch (error) {
            if (error && error.unauthorized === true) {
                // 401 的副作用必须在锁内重新确认「这份 401 仍属于当前绑定，且
                // 没有 logout 正在跑」。两处都要查：
                //  1. isLogoutInFlight：logout 一开始就 bump 世代并同步打标。
                //     取数期间开始的 logout 已经在自己那条路径上清理，这里再清
                //     一次会撞上「信封已空、Custom 归属无法判断」的状态，让
                //     logout 报 custom_cleared=false，UI 随即强删用户自己配的
                //     Custom URL/模型——清理了不相干的东西。
                //  2. epoch 必须在**进锁前**采样（用上面那个 requestEpoch）。
                //     在这里或锁内现取 epochFor，等于拿 logout 已经 bump 过的
                //     新世代去比，那次 bump 就白检了；而且 logout 本地清理失败
                //     留下的残封信封凭据仍是 A，现取 epoch 会匹配上，把这条迟到
                //     401 当成当前绑定的失效，连带摘掉用户刚新建的连接会话。
                const handled = await withRootLock(root, async () => {
                    if (isLogoutInFlight(root)) return false;
                    // 有在途连接会话时不得当场清理：同账号重新授权期间，网关在
                    // 签发新凭据的同一步就撤销了旧凭据，旧凭据的这条 401 是**预期
                    // 内**的。清理会 bump 世代，把紧接着落地的 approved 判成
                    // epoch_changed 丢弃——而网关侧新凭据已经发出、无法再来一次。
                    //
                    // 但也不能直接丢掉：若这笔连接最终没换成绑定（用户取消、
                    // poll 404、写库耗尽），这条失效就是真的，用户会一直看到
                    // 「已授权」而实际凭据已废。所以按 root 记一条待复核凭据，
                    // 由连接收尾路径（成功换绑则不判、失败则补判）处置。
                    // 登记前先核 epoch：迟到的旧 401 不得覆盖当前凭据的有效记录。
                    // 单槽只有一条，A 的迟到 401 盖掉 B 的登记后，结算只比对 A，
                    // 真正失效的 B 就永远不会被清。
                    if (epochFor(root) !== requestEpoch) return false;
                    if (connectSessionFor(root) !== null || connectStarting.has(root)) {
                        deferredInvalidation.set(root, credential);
                        return false;
                    }
                    const outcome = await invalidateLoginLocked(directories, credential, requestEpoch);
                    if (outcome === 'read_failed') {
                        // 锁内复读暂时失败：无法判定这条 401 是否仍属于当前绑定。
                        // 丢掉它，读盘恢复后 /status 会把一条刚收到 401 的绑定报成
                        // authorized（用户看到「已授权」而凭据已废）。登记待结算，
                        // 让下一次收尾在同一 epoch 内重判；仍按冲突回答——此刻
                        // 没能证明失效已落地，不该让 UI 去清当前绑定。
                        deferredInvalidation.set(root, credential);
                        return false;
                    }
                    return outcome;
                });
                if (!handled) {
                    // 不是这条绑定的失效（已重绑），或 logout 正在处理：不报
                    // 「登录已失效」（那会让 UI 清掉当前有效绑定），报冲突。
                    sendError(res, new GatewayError(409, 'binding_changed', MESSAGE_BINDING_CHANGED));
                    return;
                }
                sendError(res, loginInvalid());
                return;
            }
            // 白名单是两对 (status, code)，不是两个集合的笛卡尔积：契约里
            // 403 只配 quota_relation_invalid、503 只配 quota_unavailable。
            // 若按「status ∈ {403,503} 且 code ∈ {两码}」放行，上游给
            // 403/quota_unavailable 或 503/quota_relation_invalid 也会照原样透出，
            // 于是网关的错误面被插件改写成了契约里不存在的组合。
            if (error && ((error.upstreamStatus === 403 && error.upstreamCode === 'quota_relation_invalid')
                || (error.upstreamStatus === 503 && error.upstreamCode === 'quota_unavailable'))) {
                sendError(res, new GatewayError(
                    error.upstreamStatus,
                    error.upstreamCode,
                    error.upstreamStatus === 403 ? MESSAGE_QUOTA_RELATION : MESSAGE_QUOTA_UNAVAILABLE,
                ));
                return;
            }
            sendError(res, queryFailure(error));
            return;
        }

        // 复核 + 发送在同一把锁内完成。
        await withRootLock(root, async () => {
            if (isLogoutInFlight(root)) {
                sendError(res, new GatewayError(409, 'logout_in_flight', MESSAGE_LOGOUT_IN_FLIGHT));
                return;
            }
            // 进锁后先核世代：取数期间若有 logout/新登录推进过世代，本次结果
            // 已不属于当前绑定。
            if (epochFor(root) !== requestEpoch) {
                sendError(res, new GatewayError(409, 'binding_changed', MESSAGE_BINDING_CHANGED));
                return;
            }
            // 取数期间可能刚发生一次登录失效清理（另一标签的 401 路径）：清理
            // 失败会留下残封信封，此时信封本身看不出问题，只有失效标记知道。
            const marker = connectInvalidFor(root);
            if (marker !== null && marker.reason === LOGIN_INVALID_REASON) {
                sendError(res, loginInvalid());
                return;
            }
            let current = await readBindingRecordFor(directories);
            // 老信封没有代际：在本锁内回填一次。适配器自己会重读并只在仍缺
            // 该字段时才铸值，所以两个标签并发首次走到这里不会各铸一个。
            let backfilled = false;
            if (current && current.loginCredential === credential && current.authGeneration === ''
                && backfillAuthGeneration) {
                const generation = await backfillAuthGeneration(directories, credential);
                if (generation !== '') {
                    // 回填写盘后重读整条记录，不把新代际贴到锁内读到的旧对象上。
                    current = await readBindingRecordFor(directories);
                    backfilled = true;
                }
            }
            if (backfilled) {
                // 与 /status 一致：回填后按新代际刷新已激活的内存映射；若无法
                // 恢复则由锁内复核撤销陈旧映射，避免后续中继请求全部 401。
                try {
                    await reactivateRelayMappingFromRecord(directories, current);
                } catch { /* best effort; reconcile below revokes stale mapping */ }
                try {
                    await reconcileRelayMappingLocked(directories);
                } catch { /* fail-closed: relay rechecks */ }
            }
            // 三重复核：凭据没换、代际仍是请求发起时那一个、且确实已有代际。
            // 只比凭据会漏掉「同账号重绑」——凭据不变但代际变了，那份摘要属于
            // 上一次绑定。
            //
            // 请求侧代际为空＝老信封的首次取数（发起时还没有代际）。这一种放行，
            // 条件是锁内已完成回填（下面 authGeneration === '' 会拦住回填失败），
            // 且凭据未变。它不构成新洞：老信封本来就没有更旧的绑定可混淆。
            const generationUnchanged = requestGeneration === ''
                || current && current.authGeneration === requestGeneration;
            if (!current || current.loginCredential !== credential
                || current.authGeneration === ''
                || !generationUnchanged) {
                // 绑定已变（重绑/清理）、还没铸过代际（回填没成功），或摘要取自
                // 另一次重绑：不拿旧数据充新绑定，也不发一份 UI 无法配对的结果。
                sendError(res, new GatewayError(409, 'binding_changed', MESSAGE_BINDING_CHANGED));
                return;
            }
            // 读盘是最后一次 await；发响应前再核一次，闭合「读盘期间开始 logout」
            // 这个窗口（设计稿 §5.4 要求查至发送前）。
            //
            // logout 必须单独报 logout_in_flight：它一开始就 bump 世代但清盘要
            // 等本锁，期间 /status 仍可能报同一代际的 authorized。若这里报
            // binding_changed，UI 会把「可被 /status 确认解除」的冲突当普通重绑，
            // 冲突解除后旧绑定（远端撤销尚未完成）的钱包数字又能回退展示。
            if (isLogoutInFlight(root)) {
                sendError(res, new GatewayError(409, 'logout_in_flight', MESSAGE_LOGOUT_IN_FLIGHT));
                return;
            }
            if (epochFor(root) !== requestEpoch) {
                sendError(res, new GatewayError(409, 'binding_changed', MESSAGE_BINDING_CHANGED));
                return;
            }
            sendJson(res, 200, { generation: current.authGeneration, summary });
        });
    }

    async function statusHandler(req, res) {
        let statusSettleDirectories = null;
        try {
            // F1：Host 闸先于身份。
            assertAllowedHost(req, allowedHosts);
            // spec B1：全部路由缺 req.user → 401（不再沿用旧 403）。
            const directories = planRequireDirectories(req);
            assertSameOriginForGet(req);
            statusSettleDirectories = directories;
            // 结算必须发生在读记录之前：connectSessionFor 会在下面顺手清掉过期
            // 会话，若把结算留在 finally，本次响应就会用「还没清掉的信封」把
            // 已知失效的绑定报成 authorized，已打开的面板要等到下一轮 /status
            // 才纠正（收起态周期是一小时）。
            // 结算一次，让「本次之前就登记」的失效落地。下面发响应前还会
            // 再判一次——这个布尔值只是加速：中间每个 await 里都可能新登记
            // 一条 401，拿它当整段请求的不变事实会漏掉后到的那条。
            await settleDeferredInvalidation(directories);
            const record = await readBindingRecordFor(directories);
            try {
                await reconcileRelayMapping(directories);
            } catch { /* fail-closed: reconcile is best-effort; relay requests recheck mapping */ }
            const marker = connectInvalidFor(directories.root);
            // F4：只有登录失效标记才压过信封；连接请求失效只走 /connect/status。
            const loginInvalid = marker !== null && marker.reason === LOGIN_INVALID_REASON;
            // 老信封没有代际：在锁内回填一次，让 UI 从这里就能拿到可配对的代际。
            // 适配器在锁内重读、只在仍缺该字段时铸值（两个标签并发首次也只会
            // 铸一个）；失败不阻塞 /status，只是本次不透出代际。
            //
            // 回填后必须**重读整条记录**，不能把新代际贴到锁外读到的旧对象上：
            // 两者之间可能已经完成一次重绑（另一标签换号），拼出来的会是
            // 「A 的 username + B 的代际」，而 UI 正是拿这对组合做展示判定的。
            let statusRecord = record;
            let backfillAttempted = false;
            if (record && !loginInvalid && record.authGeneration === '' && backfillAuthGeneration) {
                backfillAttempted = true;
                const root = directories.root;
                await withRootLock(root, async () => {
                    await backfillAuthGeneration(directories, record.loginCredential);
                    // 无论回填成败都要重读：等锁期间那条绑定可能已被 logout
                    // 清理掉（回填读到空信封、返回空串），此时 statusRecord 若
                    // 仍是锁外读到的旧 A，响应就会把一条已经不存在的绑定报成
                    // authorized。这条不依赖任何外部写入。
                    statusRecord = await readBindingRecordFor(directories);
                });
            }
            // 旧信封回填 auth_generation 后，已激活的内存映射仍带着旧空代际，
            // verifyMapping 会因代际不一致拒绝所有中继请求。按新记录刷新映射
            // 后再复核一次；若无法恢复则让 reconcile 撤销陈旧映射（fail-closed）。
            if (backfillAttempted) {
                if (statusRecord && !loginInvalid && statusRecord.authGeneration !== '') {
                    try {
                        await reactivateRelayMappingFromRecord(directories, statusRecord);
                    } catch { /* best effort; reconcile below revokes stale mapping */ }
                }
                try { await reconcileRelayMapping(directories); } catch { /* fail-closed: relay rechecks */ }
            }
            // 只有实际报告 authorized 时才做机会式探活；logout 在飞时不探活，
            // 否则探活 401 会在退出流程里触发一次清理。
            if (statusRecord && !loginInvalid && !isLogoutInFlight(directories.root)) {
                maybeProbeLogin(directories, statusRecord);
                maybeRetryCustomSync(directories);
            }
            // relay 状态要读 settings/secret，可能是本处理器最后一次 await。
            // 放在最终复核之前，并在其后重读绑定记录，避免并发 logout/重绑在
            // relayStatusPayload 等待期间落地后仍把旧信封报成 authorized。
            let relayPayload = null;
            let relayRecordBefore = null;
            if (relayRuntime) {
                relayRecordBefore = statusRecord;
                relayPayload = await relayStatusPayload(directories, statusRecord);
                try {
                    statusRecord = await readBindingRecordFor(directories);
                } catch {
                    statusRecord = null;
                }
            }
            // 发响应前再判一次：读记录、回填代际与 relay 状态这些 await 里可能
            // 又登记了一条失效（并发的查询面 401）或完成了 logout。此时信封还是
            // 旧的，不能用它报 authorized。判据必须包含「结算在途」与「失效标记」
            // 两样：待结算记录在进锁前就被删掉了，所以正在清理时 has() 是 false；
            // 清理尚未走到 markConnectInvalid 之前，失效标记也还是空的。只看
            // has() 会让一次正在落地的失效在这段窗口里被报成 authorized。
            const stillMarker = connectInvalidFor(directories.root);
            const stillLoginInvalid = stillMarker !== null
                && stillMarker.reason === LOGIN_INVALID_REASON;
            const stillPending = deferredInvalidation.has(directories.root)
                || deferredSettling.has(directories.root)
                // 直接 401 清理（没有在途连接，因此既无 deferred 记录也无
                // 在途结算）也只挂在 invalidationClearing 上。漏掉它，清理
                // 进行中的那笔 /status 就会用旧信封报 authorized。
                || invalidationClearing.has(directories.root)
                // logout 在飞：信封与代际都还没变（清盘要等锁），但这条绑定
                // 已经不能再展示了。退出流程里的任何一次 /status 都必须按
                // 暂态回答，否则 UI 会在退出过程中继续把旧账号报成已授权，
                // 甚至据此重新拉一遍查询面。
                || isLogoutInFlight(directories.root)
                // F4：只有 login_invalidated 才压过信封；poll 404/取消这类连接
                // 请求层面的失效只走 /connect/status。
                || stillLoginInvalid;
            // 三样都要用**重判后**的值：body 里的 invalid 态与该标记的两个清理
            // 旗标必须来自同一次读取。若只把信封置 null、却把回填前的旧
            // loginInvalid/marker 传下去，响应会变成 not_connected——UI 因此
            // 停掉周期刷新，也不执行登录失效时的 Custom URL 清理。
            // 结算在途但还没设标记、会话也已过期时，若只把 record 置 null，
            // body 会落到 not_connected——UI 据此停掉周期刷新，也不再执行登录
            // 失效时的 Custom URL 清理，用户就停在半截状态。这里按「已知失效、
            // 尚未收尾」报 invalid，并用专门的暂态 reason：终态语义会让 UI
            // 立刻强清用户自配的 Custom URL/模型，而这条绑定下一拍可能就被
            // 正常清掉。清理旗标按当前已知值给出，暂态下通常还都是缺省。
            const transientInvalid = stillPending && !stillLoginInvalid;
            const finalSession = connectSessionFor(directories.root);
            const statusBody = buildStatusBody(
                stillPending ? null : statusRecord,
                finalSession !== null,
                stillLoginInvalid || transientInvalid,
                stillLoginInvalid ? LOGIN_INVALID_REASON : null,
                stillMarker !== null && stillMarker.localCleared === true,
                stillMarker !== null && stillMarker.customCleared === true,
            );
            if (relayRuntime) {
                const sameRelayRecord = relayStatusRecordToken(relayRecordBefore)
                    === relayStatusRecordToken(statusRecord);
                statusBody.relay = (stillPending || !sameRelayRecord)
                    ? { ...relayPayload, faces: [] }
                    : relayPayload;
            }
            sendJson(res, 200, statusBody);
        } catch (error) {
            sendError(res, error);
        } finally {
            // 普通 /status 也是「连接可能已经没人收尾」的观察点：用户点了授权就
            // 关掉页面、从此不再打 /connect/status 时，会话过期由这里的
            // connectSessionFor 惰性清理，但清理本身不结算——所以在这里补一次。
            // 没有待结算记录时是空操作。
            if (statusSettleDirectories !== null) {
                try {
                    await settleDeferredInvalidation(statusSettleDirectories);
                } catch {
                    // best effort：下次凭据校验仍会暴露失效。
                }
            }
        }
    }

    async function loginHandler(req, res) {
        try {
            assertAllowedHost(req, allowedHosts);
            // spec B1：缺 req.user → 401；目录形态非法仍 403。
            planRequireDirectories(req);
            // 登录/凭据交付未交付：即便存在专用 secret 也不得报告登录完成。
            sendJson(res, 501, {
                error: {
                    code: 'pass_binding_unavailable',
                    message: MESSAGE_STATUS,
                },
            });
        } catch (error) {
            sendError(res, error);
        }
    }

    // ===== POST /connect（B1 v3 网页授权发起）=====
    // 写面：无 req.user 401；同源校验；单槽内存会话按 directories.root 复用
    // 存活请求（同槽幂等）。响应仅 {status, authorize_url}——polling_secret /
    // request_ref 不出服务端。
    async function connectHandler(req, res) {
        let settleDirectories = null;
        // 在途发起标记的撤销入口。用 let 声明在 try 之外，让 catch 也能调用：
        // 占位之前就失败（上游 start 抛错、取目录/同源失败）时标记还挂着，
        // 不撤销会让后来的 401 一直以为有连接在途，无限推迟清理。
        let releaseConnectStart = null;
        try {
            assertAllowedHost(req, allowedHosts);
            const directories = planRequireDirectories(req);
            // 与 /connect/status 同一条纪律：严格同源校验通过之后才取得 finally
            // 结算资格——被 403 挡下的请求不得产生密钥库写副作用。
            assertSameOrigin(req);
            settleDirectories = directories;
            const root = directories.root;
            // 任意可观测插件路由都要复核 relay 映射是否仍与当前 settings 一致；
            // 先启动复核但不阻塞上游 start 的调度，既有会话提前返回与落会话前
            // 都必须等它完成。
            const reconcilePromise = reconcileRelayMapping(directories).catch(() => {});
            // 先结算上一次未收尾的延迟失效，再取会话与采样 epoch：反过来的话，
            // 下面 connectSessionFor 的过期清理会触发结算，bump 掉我们刚采到的
            // startEpoch，把紧接着的上游成功响应误判成 409。没有待结算记录时
            // 这里不产生任何动作（settle 内部直接返回）。
            //
            // 顺序很重要：**先复用既有会话，再判未兑现**。用户在授权页期间重复
            // 点击「连接 Apercus」时，既有会话正是他要的那一个；此时若有条旧
            // 绑定的失效被登记成待结算，它因「有连接在途」而无法兑现（返回
            // true）。若先把 true 当致命错误，重复点击会得到 409 not_connected，
            // 而实际上第一笔连接完好、页面也已打开——用户看到的是一个假的失败。
            const existing = connectSessionFor(root);
            if (existing) {
                await reconcilePromise;
                sendJson(res, 200, { status: 'pending', authorize_url: existing.authorizeUrl });
                return;
            }
            // 入口结算没能兑现（读盘失败、被在途发起挡住、接力到上限）时不要
            // 发起新连接：这条失效还在，此刻采到的 epoch 随时会被下一轮清理
            // bump 掉，上游签发的凭据会被判 epoch_changed 丢弃。按「连接未
            // 完成」失败，让用户在下一次点击时走干净的一轮。
            if (deferredInvalidation.has(root) || deferredSettling.has(root)) {
                const unsettled = await settleDeferredInvalidation(directories);
                if (unsettled === true) throw notConnected();
            }
            // 结算期间可能已有别的请求写入会话（并发点击）：再复用一次。
            const settledExisting = connectSessionFor(root);
            if (settledExisting) {
                sendJson(res, 200, { status: 'pending', authorize_url: settledExisting.authorizeUrl });
                return;
            }

            let started;
            // S3：记录发起时的世代；logout / 登录失效可能发生在 await 期间，
            // 返回后世代已变则丢弃本次 start 结果（不写会话、不报 pending）。
            const startEpoch = epochFor(root);
            // start 与「占位」必须是**同一个在途操作**：上游 I/O 结束时不能就
            // 撤掉 connectStarting——那会在「已拿到 authorize_url、会话还没进
            // 锁」之间留一个空档。此空档里到达的 401 会认为没有在途连接，走
            // 直接清理并排在占位之后：/connect 先回 200 pending，清理随后摘掉
            // 刚放的会话，首次轮询就回 invalid。同一空档里第二笔 /connect 也
            // 看不到在途操作，会重复发上游 start。
            // 所以 promise 保留到占位落定（成功、复用或明确失败）才撤销；等待
            // 者拿到的是真实 start 结果，不是占位信号。
            const inFlight = connectStarting.get(root);
            let ownStart = null;
            if (inFlight) {
                started = await inFlight;
            } else {
                ownStart = Promise.resolve().then(() => gatewayClient.startConnect());
                connectStarting.set(root, ownStart);
                try {
                    started = await ownStart;
                } catch (error) {
                    // 发起失败：没有占位可等，立刻撤销，别让后来者等一个死值。
                    if (connectStarting.get(root) === ownStart) connectStarting.delete(root);
                    throw error;
                }
            }
            // 占位落定后由发起者撤销（只删自己放进去的：logout + 新连接可能
            // 已换成新的一笔）。
            const releaseStart = () => {
                if (ownStart !== null && connectStarting.get(root) === ownStart) {
                    connectStarting.delete(root);
                }
            };
            releaseConnectStart = releaseStart;
            await reconcilePromise;
            // 会话占位必须与失效清理同锁串行：上游 I/O 留在锁外（不能把网络
            // 往返塞进全局串行区），但「检查有没有失效 → 写会话」这一小段要
            // 进锁。反例：摘要直接 401 已经 bump 世代、正卡在 clearBinding 里，
            // 本请求采到的是 bump 后的 epoch、检查全过，于是 200 pending 且会
            // 话落在 Map 上；清理随后恢复执行，在锁内无条件删掉刚返回成功的
            // 那笔会话，下一次 /connect/status 不去网关就回 invalid。
            // 直接进锁即可覆盖那一整段（清理的读、清、摘会话都在锁内）：只等
            // invalidationClearing 不够，它要等清理复读完信封才发布，那之前
            // 有窗口。logout 不需要单独判——它的 beginLogout 与 bumpEpoch 在同
            // 一个同步回合，epoch 比对已经覆盖。
            const placement = await withRootLock(root, () => {
                if (epochFor(root) !== startEpoch) return { kind: 'epoch_changed' };
                // 上游 start 期间新登记的延迟失效：它的结算会在落点之后摘掉
                // 刚装上的会话，放进去只会被吞。
                //
                // 但这条记录可能恰恰是重新授权的**预期产物**：另一标签的
                // /plan 或查询面撞上旧凭据的 401（网关签发新凭据时同时撤销了
                // 旧凭据）。把它当作失败，等于让用户点了授权却拿不到授权页，
                // 新凭据已在网关侧签发、无法重来。落点意味着本请求即将用
                // approved 换掉整条绑定，那条针对旧凭据的 401 不该清理当前
                // 绑定。
                //
                // 但也不能作废：若这笔连接最终没换成绑定（用户取消、会话
                // 过期、写库重试耗尽），这条失效就是真的，作废后 /status 会把
                // 已撤销的凭据一直报成 authorized，探活缓存还能把假象维持一
                // 小时。记录留着即可——会话在途期间 settleDeferredInvalidation
                // 见到会话就原样返回（不兑现、不清绑定，/status 按暂态 invalid
                // 展示）；approved 写库成功时 writeApprovedFor 自己删掉它，失败
                // 收尾则由 settle 补判。见下方注释与 connectHandler finally。
                const raced = connectSessionFor(root);
                if (raced) return { kind: 'raced', session: raced };
                const session = {
                    pollingSecret: started.pollingSecret,
                    requestRef: started.requestRef,
                    authorizeUrl: started.authorizeUrl,
                    expiresAtMs: now() + CONNECT_TTL_MS,
                    lastPollAtMs: now(),
                    pollAttempted: false,
                    pollInFlight: false,
                    approved: null,
                    writeInFlight: false,
                    writeFailures: 0,
                    // H11：会话创建时的世代；approved 写库在锁内要求它与当前
                    // epoch 一致，logout bump 后旧会话（即使仍在内存）不得落库。
                    startEpoch,
                };
                connectSessions.set(root, session);
                return { kind: 'placed', session };
            });
            // 占位已落定（无论哪种 kind）：现在才允许撤销在途标记，让后来的
            // 401 与 /connect 看到真实状态。
            releaseStart();
            if (placement.kind === 'epoch_changed') {
                throw notConnected();
            }
            // F4：发起新连接不再清除失效标记（旧标记留到新 approved 写库成功
            // 或用户显式成功重连时才清；发起/丢弃不代表登录恢复）。
            // 并发双击时另一请求可能已写入会话：复用同一 authorize_url。
            sendJson(res, 200, { status: 'pending', authorize_url: placement.session.authorizeUrl });
        } catch (error) {
            // 走到这里可能是在占位之前就失败了（取目录、同源、上游 start）；
            // 那时在途标记还挂着，必须撤销，否则后来的 401 会一直以为有连接。
            if (typeof releaseConnectStart === 'function') releaseConnectStart();
            // 固定 upstream 错误形态与文案，不携带门户错误细节。
            sendError(res, error instanceof GatewayError ? error : upstreamUnavailable());
        } finally {
            // 发起失败（上游不可用、epoch 变化）：没有会话、UI 也不会启动
            // /connect/status 轮询，延迟失效必须在这里补判，否则那条记录永远
            // 不落地，/status 会一直把已撤销的凭据报成 authorized。
            if (settleDirectories !== null) {
                try {
                    await settleDeferredInvalidation(settleDirectories);
                } catch {
                    // best effort：下次凭据校验仍会暴露失效。
                }
            }
        }
    }

    // 写 approved 取件：双命名空间都成功才算成功（写失败不标记已授权）。
    // 重试只重写、不重新 poll（consume-once 已消费在途凭据）。
    // S3：expectedEpoch 是 approve 时的世代；写前变了 → 'epoch_changed'（不
    // 落库）。写期间被 logout / 登录失效插队（写完后世代再变）也按
    // 'epoch_changed' 丢弃，绝不回报 authorized（记录可能已被清理或残留，
    // 由 /status 的失效标记兜底）。
    // F3：每次 approved 写库成功 → bumpEpoch，使任何更早发起、仍在途的
    // refreshKey/applyModel 在写前复核时被丢弃（读取者不能把旧 key 落到新登录）。
    // F5：每 root 的写失败累计到 APPROVED_WRITE_MAX_ATTEMPTS 次即清会话并标记
    // 连接失效；前 3 次保持 approved 取件，后续 /connect/status 重试写库。
    //
    // 撤销一条「已取到但不会落盘」的 approved 登录凭据。fire-and-forget：
    // 失败不影响丢弃流程（门户 revoke-all 兜底），网关对已撤销凭据回 401 按
    // 已退出处理，重复撤销幂等。缺这条撤销时，用户以为已退出，网关侧仍有一条
    // 可经 /me/key 取 key 的有效凭据（最短也要等到 TTL 或下一次批准才失效）。
    function revokeAbandonedCredential(loginCredential) {
        if (typeof loginCredential !== 'string' || loginCredential.length === 0) return;
        try {
            const pending = gatewayClient.logout(loginCredential);
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});        } catch {
            // 撤销失败不影响丢弃流程。
        }
    }

    // B3 模型接入确认前的信封写入（approved 恰一次交付）。写入失败保留 approved
    // 取件、下一次 /connect/status 重试；前 3 次保持 approved 取件，后续 /connect/status 重试写库。
    async function writeApprovedFor(directories, session, expectedEpoch) {
        if (session.writeInFlight || !session.approved) return 'pending';
        const root = directories.root;
        // 写流程用局部快照：TTL/失效清理可能在写期间把 session.approved 置空，
        // 回读比对不能再依赖那个可变字段（否则 TypeError 被吞成 failed，而
        // 信封里可能已写入刚被撤销的凭据）。
        const approved = session.approved;
        // H11：会话必须仍是该 root 的当前会话，且会话创建世代未变；logout
        // 在 bumpEpoch 后同步摘除会话，任何迟到 approved 结果一律丢弃。
        const mapCurrent = connectSessions.get(root) === session;
        if (!mapCurrent
            || epochFor(root) !== session.startEpoch
            || epochFor(root) !== expectedEpoch) {
            // approved 已取到但不会落盘（会话已被 logout/新会话摘除）：撤销这条
            // 刚签发的登录凭据，别留下一个用户以为已退出的远端凭据。
            const abandoned = session.approved;
            session.approved = null;
            if (abandoned) revokeAbandonedCredential(abandoned.loginCredential);
            if (mapCurrent) {
                connectSessions.delete(root);
                if (epochFor(root) !== session.startEpoch) {
                    markConnectInvalid(root, Number.POSITIVE_INFINITY, LOGIN_INVALID_REASON);
                }
            }
            return 'epoch_changed';
        }
        session.writeInFlight = true;
        let lockedOutcome = 'failed';
        try {
            // G9：approved 写库与其他适配器变更串行；锁内复核 epoch，写后再读回
            // 信封核对 credential/key/username（落库内容必须就是本次取件）。
            lockedOutcome = await withRootLock(root, async () => {
                // logout 在飞时一律不写：logout 已经 bump 过世代，此刻才开始
                // 的连接会话带的是**新**世代，epoch 比对拦不住它；而 logout
                // 随后会报告「已清」，用户以为退出成功，新绑定的凭据却仍可用。
                //
                // 必须与 epoch_changed 分开返回：那条路径会挂上永久的
                // LOGIN_INVALID_REASON 标记，而这里的绑定并没有失效（只是
                // logout 排在前面）。误挂标记会让紧接着的一次 /status 报
                // invalid 且清理旗标为 false，UI 随即强清用户自配的 Custom URL。
                if (isLogoutInFlight(root)) return 'logout_in_flight';
                if (connectSessions.get(root) !== session
                    || epochFor(root) !== session.startEpoch
                    || epochFor(root) !== expectedEpoch) {
                    return 'epoch_changed';
                }
                let rawResult = false;
                try {
                    rawResult = writeBinding
                        ? await writeBinding(directories, approved)
                        : false;
                } catch {
                    rawResult = null;
                }
                // 适配器可能返回 {ok:true, warn}（如 custom_keys 淘汰告警）；只有
                // 明确失败/异常才算未写入。
                const written = rawResult === true
                    || (isPlainObject(rawResult) && rawResult.ok === true);
                if (!written) return 'failed';
                const after = await readBindingRecordFor(directories);
                if (!after
                    || after.loginCredential !== approved.loginCredential
                    || after.key !== approved.key
                    || after.username !== approved.username) {
                    // 写后回读不一致：落库内容不是本次取件（视为冲突，不报授权）。
                    return 'conflict';
                }
                return 'written';
            });
        } catch {
            lockedOutcome = 'failed';
        } finally {
            session.writeInFlight = false;
        }
        const stillCurrent = connectSessions.get(root) === session
            && epochFor(root) === session.startEpoch;
        // TTL 在写窗口内到期：会话被标记但保留。写失败/未写成时撤销凭据（不再
        // 有重试机会）；无论成败，落定后清掉这个已过期的会话。
        if (session.expiredPendingRevoke) {
            if (lockedOutcome !== 'written' && session.approved) {
                revokeAbandonedCredential(session.approved.loginCredential);
                session.approved = null;
            }
            if (stillCurrent) connectSessions.delete(root);
        }
        if (lockedOutcome === 'logout_in_flight') {
            // 绑定没失效，只是 logout 抢先。丢弃本次取件、不落库，但绝不挂
            // 失效标记：logout 自己会清，用户也不会被要求重配 Custom。
            // 锁内已在 isLogoutInFlight 检查后、写库之前返回，本条凭据确定未落盘。
            const abandoned = session.approved;
            session.approved = null;
            if (abandoned) revokeAbandonedCredential(abandoned.loginCredential);
            if (stillCurrent) connectSessions.delete(root);
            return 'epoch_changed';
        }
        if (lockedOutcome === 'epoch_changed' || lockedOutcome === 'conflict'
            || epochFor(root) !== expectedEpoch) {
            const abandoned = session.approved;
            session.approved = null;
            // conflict：写库报成功但回读不是本次取件，凭据可能已到达远端而
            // 本地没有可用记录；必须撤销。epoch_changed 的替换方（logout/
            // 失效清理/新会话）已各自撤销，这里不重复。
            if (lockedOutcome === 'conflict' && abandoned) {
                revokeAbandonedCredential(abandoned.loginCredential);
            }
            if (stillCurrent) {
                connectSessions.delete(root);
                // 写前/写后世代变化或落库内容不一致：残留记录不得在 /status
                // 回 authorized。H10：该标记若已是 login_invalidated 不会被降级。
                markConnectInvalid(root, Number.POSITIVE_INFINITY, LOGIN_INVALID_REASON);
            }
            return 'epoch_changed';
        }
        if (lockedOutcome === 'written') {
            session.approved = null;
            session.writeFailures = 0;
            // 换绑成功：待复核的失效属于旧凭据，作废。
            deferredInvalidation.delete(root);
            // F3/F4：approved 写库成功是唯一清除连接失效标记的路径之一；
            // 同时 bump epoch，作废所有更早的在途刷新/接入结果。
            bumpEpoch(directories.root);
            connectInvalid.delete(directories.root);
            return 'written';
        }
        session.writeFailures += 1;
        if (session.writeFailures >= APPROVED_WRITE_MAX_ATTEMPTS) {
            // 重试耗尽：这条取件不会再落盘，撤销刚签发的凭据。
            const abandoned = session.approved;
            session.approved = null;
            if (abandoned) revokeAbandonedCredential(abandoned.loginCredential);
            if (connectSessions.get(directories.root) === session) {
                connectSessions.delete(directories.root);
            }
            markConnectInvalid(directories.root, undefined, AUTHORIZATION_WRITE_FAILED_REASON);
            return 'failed_exhausted';
        }
        return 'failed';
    }

    // /connect/status 写失败且会话已不存在时按存储态回答。两个失败分支必须
    // 共用同一判据：在途失效/结算/清理与 logout 可能在读盘期间刚开始，只查
    // connectInvalid 会把正在被撤销的旧绑定报成 authorized。成功写入后的
    // map-mismatch 分支走各自语义（凭据已落盘，不适用本判据）。
    async function answerFromStoredBinding(res, directories, root) {
        const record = await readBindingRecordFor(directories);
        const connectInvalidNow = connectInvalidFor(root);
        const invalidPending = deferredInvalidation.has(root)
            || deferredSettling.has(root)
            || invalidationClearing.has(root)
            || isLogoutInFlight(root)
            || (connectInvalidNow !== null && connectInvalidNow.reason === LOGIN_INVALID_REASON);
        sendJson(res, 200, record && connectInvalidNow === null && !invalidPending
            ? { status: 'authorized', ...(record.username ? { username: record.username } : {}) }
            : { status: 'invalid' });
    }

    // ===== GET /connect/status（B1 v3 连接状态轮询）=====
    // 同源软闸；服务端节流 ≥5 秒轮询网关；响应仅 {status, username?}，永不返回
    // polling_secret / request_ref / login_credential / key。approved 先落密钥库
    // 再报 authorized；写失败保留 approved 取件在内存，下次查询重试写入（pending）。
    async function connectStatusHandler(req, res) {
        let settleDirectories = null;
        try {
            assertAllowedHost(req, allowedHosts);
            const directories = planRequireDirectories(req);
            // H9：该路由触发上游轮询 + 可能写库，要求严格同源（见函数注释）。
            // 严格同源校验**通过之后**才取得 finally 结算资格：被 403 挡下的请求
            // 不得产生密钥库写副作用（结算会清信封）。
            assertConnectStatusOrigin(req);
            settleDirectories = directories;
            const root = directories.root;
            try { await reconcileRelayMapping(directories); } catch { /* best effort */ }
            // 与 /status 同一条纪律：结算必须在取会话与读记录之前。connectSessionFor
            // 会在下面顺手清掉过期会话，若把结算留在 finally，本次响应就会用还没
            // 清掉的信封回 authorized——客户端会当成授权成功（UI 会重新显示退出
            // 按钮并覆盖登录提示），而失败其实早已发生。
            await settleDeferredInvalidation(directories);
            const handlerEpoch = epochFor(root);
            const session = connectSessionFor(root);

            if (!session) {
                const record = await readBindingRecordFor(directories);
                // F4：连接请求层面的失效标记（poll 404/取消/过期/授权写库重试
                // 耗尽）只在本端点报 invalid；/status 只看 login_invalidated。
                const connectInvalid = connectInvalidFor(root);
                // 读记录之后重判，判据与 /status 同源：这次 await 里可能新登记了
                // 一条失效；而记录在进锁前就被删掉，结算在途时 has() 是 false；
                // 清理走到 markConnectInvalid 之前标记也还是空的。四样都要看：
                // logout 在飞时信封与代际都还没变，但这条绑定已经不能再展示。
                const invalidPending = deferredInvalidation.has(root)
                    || deferredSettling.has(root)
                    || invalidationClearing.has(root)
                    || isLogoutInFlight(root)
                    || (connectInvalid !== null && connectInvalid.reason === LOGIN_INVALID_REASON);
                if (record && connectInvalid === null && !invalidPending) {
                    const body = { status: 'authorized' };
                    if (record.username) body.username = record.username;
                    sendJson(res, 200, body);
                } else {
                    // 无会话、无记录（或存在失效标记）：未完成的连接（枚举只有
                    // connecting/pending/authorized/invalid，按 invalid 如实回答）。
                    sendJson(res, 200, { status: 'invalid' });
                }
                return;
            }

            // approved 已取到但密钥库写失败：每次 status 重试写入，不重新 poll。
            // 正在写库时 writeApprovedFor 自己返回 pending——不能在这里跳过重试
            // 落进 poll：polling_secret 已被消费，并发请求会拿到 404 并把会话删掉。
            if (session.approved) {
                const approvedUsername = session.approved.username;
                const written = await writeApprovedFor(directories, session, handlerEpoch);
                if (written === 'written') {
                    if (connectSessions.get(root) !== session) {
                        // 写入期间 logout / 新连接已接管：不删除新会话、不误报。
                        // F3 已 bump epoch，不能再用 handlerEpoch 复核。
                        const record = await readBindingRecordFor(directories);
                        const invalidNow = connectInvalidFor(root);
                        sendJson(res, 200, record && invalidNow === null && !isLogoutInFlight(root)
                            ? { status: 'authorized', ...(record.username ? { username: record.username } : {}) }
                            : { status: 'invalid' });
                        return;
                    }
                    connectSessions.delete(root);
                    const body = { status: 'authorized' };
                    if (typeof approvedUsername === 'string' && approvedUsername.length > 0) {
                        body.username = approvedUsername;
                    }
                    sendJson(res, 200, body);
                    return;
                }
                if (written === 'epoch_changed') {
                    // approve↔logout：世代变了，丢弃取件，不落库、不报 authorized。
                    sendJson(res, 200, { status: 'invalid' });
                    return;
                }
                if (written === 'failed_exhausted') {
                    // F5：授权写库连续失败达上限；会话已清、失效标记已置，UI
                    // 按 invalid 提示用户重新连接。
                    sendJson(res, 200, { status: 'invalid' });
                    return;
                }
                if (connectSessions.get(root) !== session) {
                    // 会话被 logout / 新连接覆盖：按当前存储态回答；失效标记
                    // 优先，残留信封不得回 authorized。
                    await answerFromStoredBinding(res, directories, root);
                    return;
                }
                sendJson(res, 200, {
                    status: 'pending',
                    write_retry: { attempt: session.writeFailures, max: APPROVED_WRITE_MAX_ATTEMPTS },
                });
                return;
            }

            const current = now();
            if (!session.pollAttempted && current - session.lastPollAtMs < CONNECT_POLL_INTERVAL_MS) {
                sendJson(res, 200, { status: 'connecting' });
                return;
            }
            if (session.pollInFlight || current - session.lastPollAtMs < CONNECT_POLL_INTERVAL_MS) {
                // 节流窗口内/上一次 poll 在途：不并发打门户，直接回答缓存态。
                sendJson(res, 200, { status: 'pending' });
                return;
            }
            session.lastPollAtMs = current;
            session.pollAttempted = true;
            session.pollInFlight = true;
            let polled;
            try {
                polled = await gatewayClient.pollConnect(session.pollingSecret);
            } catch {
                // 轮询失败保留会话：下次查询（≥5 秒后）自动重试。
                throw upstreamUnavailable();
            } finally {
                session.pollInFlight = false;
            }
            // 会话可能已被二次 /connect 覆盖或 logout/TTL 清理：迟到结果不落盘。
            // approved 响应意味着网关已签发 login_credential，丢弃时必须撤销，
            // 否则用户以为已退出、网关侧仍留一条可用凭据。
            if (connectSessions.get(root) !== session) {
                if (polled.status === 'approved' && polled.connect) {
                    revokeAbandonedCredential(polled.connect.loginCredential);
                }
                sendJson(res, 200, { status: 'invalid' });
                return;
            }
            // S3：poll 期间 logout / 登录失效可能发生；世代变了则丢弃 approved。
            if (epochFor(root) !== handlerEpoch) {
                if (polled.status === 'approved' && polled.connect) {
                    revokeAbandonedCredential(polled.connect.loginCredential);
                }
                sendJson(res, 200, { status: 'invalid' });
                return;
            }
            if (polled.status === 'pending') {
                sendJson(res, 200, { status: 'pending' });
                return;
            }
            if (polled.status !== 'approved') {
                // 404（不存在/已消费/已过期/失效联动/已取消）不可区分：清会话并
                // 保留失效标记，供后续 /status 如实显示 invalid。
                connectSessions.delete(root);
                markConnectInvalid(root);
                sendJson(res, 200, { status: 'invalid' });
                return;
            }

            session.approved = polled.connect;
            const written = await writeApprovedFor(directories, session, handlerEpoch);
            if (written === 'written') {
                if (connectSessions.get(root) !== session) {
                    // 写入期间 logout / 新连接已接管：不删除新会话、不误报。
                    // F3 的 epoch bump 已发生，这里不再用 handlerEpoch 复核（否则
                    // 会把已成功写入的记录误判成 invalid）。
                    const record = await readBindingRecordFor(directories);
                    const invalidNow = connectInvalidFor(root);
                    sendJson(res, 200, record && invalidNow === null && !isLogoutInFlight(root)
                        ? { status: 'authorized', ...(record.username ? { username: record.username } : {}) }
                        : { status: 'invalid' });
                    return;
                }
                connectSessions.delete(root);
                sendJson(res, 200, {
                    status: 'authorized',
                    username: polled.connect.username,
                });
            } else if (written === 'epoch_changed') {
                // approve↔logout：不落库、不报 authorized。
                sendJson(res, 200, { status: 'invalid' });
            } else if (written === 'failed_exhausted') {
                // F5：授权写库连续失败达上限 → invalid，用户需重新连接。
                sendJson(res, 200, { status: 'invalid' });
            } else {
                // 双写失败：保留取件态，后续 status 重试写入（不重新 poll）；
                // 附重试态供 UI/诊断。若会话已被过期清理/登出/新连接摘除，
                // 这条取件不会再重试（可能已被撤销）：不能答 pending 让 UI
                // 再等一个周期，按当前存储态如实回答。
                if (connectSessions.get(root) !== session) {
                    await answerFromStoredBinding(res, directories, root);
                    return;
                }
                sendJson(res, 200, {
                    status: 'pending',
                    write_retry: { attempt: session.writeFailures, max: APPROVED_WRITE_MAX_ATTEMPTS },
                });
            }
        } catch (error) {
            sendError(res, error instanceof GatewayError ? error : upstreamUnavailable());
        } finally {
            // 每次 status 收尾都尝试结算「被延迟的失效」：成功换绑的路径已删掉
            // 那条记录（settle 内部空转），失败/取消/404 的路径则在这里补判。
            // 结算自身失败不影响本次响应（已经发出去了）。
            if (settleDirectories !== null) {
                try {
                    await settleDeferredInvalidation(settleDirectories);
                } catch {
                    // best effort：下次 status 或凭据校验仍会暴露失效。
                }
            }
        }
    }

    // ===== POST /release-custom-key（F11）=====
    // UI 在预设切换 / 生成设置就绪时若发现 custom_url 已指向非网关域，调用本
    // 路由清掉插件自有的 api_key_custom 条目（按信封 custom_keys ∪ 当前 key）。
    // 幂等：无绑定/未授权/无可识别 key 也返回 200 {cleared:true}；用户自有值
    // 不动。限频独立于 /apply-model（默认 30 次/分；阻塞型清理不做客户端
    // 节流，快速连续切换预设/生成会重复请求本路由，服务端幂等但需避免 429）。
    // G8：读取状态区分“没有信封”和“读/解析失败”。只有真正没有信封才是幂等
    // 成功；读失败时无法识别插件归属，不能报 cleared:true。
    async function readBindingForRelease(directories) {
        if (readBindingState) {
            let state = null;
            try {
                state = await readBindingState(directories);
            } catch {
                state = null;
            }
            if (state && state.status === 'ok' && isPlainObject(state.record)) {
                return { readFailed: false, record: state.record };
            }
            if (state && state.status === 'empty') {
                return { readFailed: false, record: null };
            }
            return { readFailed: true, record: null };
        }
        try {
            const raw = await readBinding(directories);
            if (raw === null || raw === undefined) {
                return { readFailed: false, record: null };
            }
            const record = normalizeBindingRecord(raw);
            if (!record) return { readFailed: true, record: null };
            return { readFailed: false, record };
        } catch {
            return { readFailed: true, record: null };
        }
    }

    function normalizeCustomClearResult(value) {
        if (value === true) return { ok: true, cleared: true };
        if (isPlainObject(value)) {
            return {
                ok: value.ok === true,
                cleared: value.cleared === true,
            };
        }
        return { ok: false, cleared: false };
    }

    async function releaseCustomKeyHandler(req, res) {
        try {
            assertAllowedHost(req, allowedHosts);
            const directories = planRequireDirectories(req);
            assertSameOrigin(req);
            takeReleaseToken(directories.root);
            const releaseBody = await readOptionalReleaseBody(req);
            const attemptId = releaseBody.attemptId;
            const tombstoneAttempts = new Set();
            const persistTombstones = async () => {
                if (typeof recordReleasedAttempt !== 'function') return true;
                let allOk = true;
                for (const id of tombstoneAttempts) {
                    try {
                        const result = await recordReleasedAttempt(directories, id);
                        if (!result || result.ok !== true || result.persisted === false) allOk = false;
                    } catch {
                        allOk = false;
                    }
                }
                return allOk;
            };
            // 无 attempt_id 的无条件清理先撤销映射以立刻中止在途请求；携带
            // attempt_id 时须先入锁确认仍属当前接入，避免误伤同目标的新接入。
            // pending_only 仅取消 prepare-only pending，不得撤销 active 映射。
            if (attemptId === null && releaseBody.pendingOnly !== true) {
                // 无条件清理一入口就作废当前接入令牌并记墓碑：即使随后 URL/
                // secret 清理失败，迟到的 /relay-sync 或 /apply-model 也不能
                // 凭旧 attempt_id 重新激活映射或写回 pending。
                const knownAttempt = relayAttemptByRoot.get(directories.root);
                if (typeof knownAttempt === 'string') {
                    rememberReleasedRelayAttempt(directories.root, knownAttempt);
                    tombstoneAttempts.add(knownAttempt);
                }
                relayAttemptByRoot.set(directories.root, SUPERSEDED_ATTEMPT);
                revokeRelayRoot(directories.root);
            }
            // H8：读取归属 + 清理整体在 root 锁内，与 approved 写库、refreshKey、
            // apply-model 串行；apply 先完成则本次按更新后的信封归属清理，apply
            // 后完成则不会在清理窗口里插队写入插件 key。
            const outcome = await withRootLock(directories.root, async () => {
                if (attemptId === null && releaseBody.pendingOnly !== true) {
                    const latestApplySeq = applyRequestSeqByRoot.get(directories.root);
                    if (typeof latestApplySeq === 'number') {
                        const currentBarrier = unconditionalReleaseBarrierByRoot.get(directories.root);
                        if (typeof currentBarrier !== 'number' || latestApplySeq > currentBarrier) {
                            unconditionalReleaseBarrierByRoot.set(directories.root, latestApplySeq);
                        }
                    }
                    // 锁内再次作废：等待锁期间并发 apply 可能已写入新令牌。
                    const latestKnown = relayAttemptByRoot.get(directories.root);
                    if (typeof latestKnown === 'string') {
                        rememberReleasedRelayAttempt(directories.root, latestKnown);
                        tombstoneAttempts.add(latestKnown);
                    }
                    relayAttemptByRoot.set(directories.root, SUPERSEDED_ATTEMPT);
                    // 等待锁期间在途 /relay-sync 可能已激活映射：入锁后先再次撤销，
                    // 即使随后墓碑落盘失败也不能让已取消接入继续可用。
                    revokeRelayRoot(directories.root);
                    // 进程重启后内存没有已知接入：补读持久化信封并墓碑其
                    // attempt_id，避免旧标签页迟到的 apply/sync 重新写入。
                    // 读盘失败时不能当“没有待墓碑令牌”继续清理并报成功：
                    // 那会留下未墓碑的持久 attempt_id，迟到的 apply 可重新写入。
                    let detailed = null;
                    try {
                        detailed = await readBindingRecordDetailed(directories);
                    } catch {
                        detailed = null;
                    }
                    if (!detailed || detailed.readFailed === true) {
                        return { status: 'read_failed' };
                    }
                    if (detailed.record && typeof detailed.record.attemptId === 'string'
                        && detailed.record.attemptId !== '') {
                        rememberReleasedRelayAttempt(directories.root, detailed.record.attemptId);
                        tombstoneAttempts.add(detailed.record.attemptId);
                    }
                    if (!(await persistTombstones())) return { status: 'failed' };
                }
                // 携带 attempt_id 时只有已知的当前接入不等于它才按 superseded
                // 跳过；映射里没有记录（例如服务重启后旧标签页清理）时，必须
                // 用请求携带的 auth_generation 与当前持久化绑定核对，防止换号后
                // 旧标签页的延迟清理误删新绑定的凭据（进程重启后内存哨兵已丢失）。
                const currentAttempt = relayAttemptByRoot.get(directories.root);
                // 登录失效清理可能因存储失败留下残留信封/凭据；此时当前
                // attempt 已被置为 superseded 哨兵，但 /release-custom-key 是
                // 契约允许的重试清理入口，必须仍能按请求的 attempt_id 清理
                // 残留。标记存在期间绑定已不可用；新登录写库成功会先清标记，
                // 之后的旧 attempt 仍按 superseded 拒绝。
                const invalidMarker = connectInvalidFor(directories.root);
                const allowInvalidatedCleanup = invalidMarker !== null
                    && invalidMarker.reason === LOGIN_INVALID_REASON;
                if (attemptId !== null) {
                    if (currentAttempt !== undefined) {
                        if (currentAttempt !== attemptId && !allowInvalidatedCleanup) {
                            // 内存令牌可能是尚未落盘就失败的新接入；此时持久化
                            // 当前接入仍是旧 attempt，不能把旧 attempt 当作
                            // superseded 写墓碑（否则下一次核对会误清有效 key）。
                            let durable = null;
                            try {
                                durable = await readBindingRecordDetailed(directories);
                            } catch {
                                durable = null;
                            }
                            if (!durable || durable.readFailed === true) {
                                // 读盘失败无法判断该 attempt 是否为持久化当前接入，
                                // 但仍须记内存墓碑，阻止迟到的同 attempt apply/sync
                                // 在读盘恢复后重新写入或激活。
                                rememberReleasedRelayAttempt(directories.root, attemptId);
                                return { status: 'read_failed' };
                            }
                            const durableAttemptId = durable.record
                                ? (durable.record.attemptId || '')
                                : '';
                            const durableReleased = !!(durable.record
                                && Array.isArray(durable.record.releasedAttempts)
                                && durable.record.releasedAttempts.includes(attemptId));
                            if (durableAttemptId === attemptId) {
                                if (durableReleased) {
                                    relayAttemptByRoot.set(directories.root, SUPERSEDED_ATTEMPT);
                                    return { status: 'superseded' };
                                }
                                // 请求释放的是持久化当前接入：按当前接入继续清理，
                                // 不写 superseded 墓碑。pending_only 在清理成功前
                                // 不改写内存令牌（成功分支会自行置 superseded）。
                                if (releaseBody.pendingOnly !== true) {
                                    relayAttemptByRoot.set(directories.root, SUPERSEDED_ATTEMPT);
                                }
                            } else {
                                // 本次取消的接入不是当前接入：记墓碑，防止其迟到
                                // 的 /apply-model 在清理之后重新写入 pending/key。
                                rememberReleasedRelayAttempt(directories.root, attemptId);
                                tombstoneAttempts.add(attemptId);
                                if (!(await persistTombstones())) return { status: 'failed' };
                                return { status: 'superseded' };
                            }
                        }
                    } else {
                        const detailed = await readBindingRecordDetailed(directories);
                        if (detailed.readFailed) return { status: 'read_failed' };
                        if (detailed.record && !allowInvalidatedCleanup) {
                            const currentGeneration = detailed.record.authGeneration || '';
                            const currentAttemptId = detailed.record.attemptId || '';
                            const sameDurableAttempt = currentAttemptId !== ''
                                && currentAttemptId === attemptId;
                            const generationMatches = releaseBody.authGeneration !== null
                                && releaseBody.authGeneration === currentGeneration;
                            if (!sameDurableAttempt || !generationMatches) {
                                if (sameDurableAttempt) {
                                    // 请求的是持久化当前接入但无法证明属于当前绑定：
                                    // 拒绝释放且不写墓碑，避免响应 superseded 却把
                                    // 有效当前接入标成已释放。
                                    return { status: 'superseded' };
                                }
                                rememberReleasedRelayAttempt(directories.root, attemptId);
                                tombstoneAttempts.add(attemptId);
                                if (!(await persistTombstones())) return { status: 'failed' };
                                return { status: 'superseded' };
                            }
                        }
                    }
                    // 若 pending_only 的原子写入已落盘（墓碑 + 轮换后的 attempt_id）
                    // 但回读失败导致内存仍保留旧 attempt，迟到的全量 release 不能
                    // 凭陈旧内存删除仍有效的 active 凭据；以持久化墓碑/令牌为准
                    // 按 superseded 跳过。
                    if (releaseBody.pendingOnly !== true && !allowInvalidatedCleanup
                        && currentAttempt === attemptId) {
                        let durable = null;
                        try {
                            durable = await readBindingRecordDetailed(directories);
                        } catch {
                            durable = null;
                        }
                        if (durable && durable.readFailed === true) {
                            return { status: 'read_failed' };
                        }
                        if (durable && durable.record
                            && durable.record.attemptId !== attemptId
                            && Array.isArray(durable.record.releasedAttempts)
                            && durable.record.releasedAttempts.includes(attemptId)) {
                            rememberReleasedRelayAttempt(directories.root, attemptId);
                            relayAttemptByRoot.set(directories.root, SUPERSEDED_ATTEMPT);
                            return { status: 'superseded' };
                        }
                    }
                    // 非 pending_only 的取消请求本身即作废该 attempt：在清理前先落盘
                    // 墓碑（清理失败或进程重启后也不能让迟到请求复活），并同步记内存
                    // 墓碑。等待锁期间在途 /relay-sync 可能已激活映射，先撤销当前
                    // 映射，墓碑落盘失败也不得让旧接入继续可用。pending_only 的墓碑
                    // 必须与 pending 清理原子落盘，避免清理失败/无 pending 时误把
                    // 仍有效的 active 接入永久标成已释放。
                    if (releaseBody.pendingOnly !== true) {
                        revokeRelayRoot(directories.root);
                        rememberReleasedRelayAttempt(directories.root, attemptId);
                        tombstoneAttempts.add(attemptId);
                        if (!(await persistTombstones())) return { status: 'failed' };
                    }
                }
                // pending_only：仅取消 prepare-only pending（尚无 new_fingerprint），
                // 保留既有 active relay credential/映射与 URL；用于 UI 因 prepare
                // 快照不匹配中止切换时，避免误删正在使用的 active 中继凭据。
                if (releaseBody.pendingOnly === true) {
                    if (typeof clearRelayPendingOwnership !== 'function') {
                        return { status: 'failed', reason: 'pending_clear_failed' };
                    }
                    let clearedPending;
                    try {
                        clearedPending = await clearRelayPendingOwnership(
                            directories, undefined, attemptId,
                        );
                    } catch {
                        return { status: 'failed', reason: 'pending_clear_failed' };
                    }
                    if (!clearedPending || clearedPending.ok !== true) {
                        const reason = clearedPending
                            && clearedPending.reason === 'pending_has_credential'
                            ? 'pending_has_credential'
                            : 'pending_clear_failed';
                        return { status: 'failed', reason };
                    }
                    if (clearedPending.cleared !== true) {
                        return { status: 'failed', reason: 'not_pending' };
                    }
                    if (attemptId !== null) {
                        // pending 清理与墓碑已原子落盘：再作废内存中的当前接入
                        // 令牌，防止迟到的全量 release（同一 attempt_id）误删之后
                        // 激活的凭据。
                        rememberReleasedRelayAttempt(directories.root, attemptId);
                        relayAttemptByRoot.set(directories.root, SUPERSEDED_ATTEMPT);
                    }
                    return { status: 'cleared', cleared: true, pendingOnly: true };
                }
                // 离开 relay 目标 / 预设切换前清理：撤销该用户内存映射。
                revokeRelayRoot(directories.root);
                if (releasePluginArtifacts) {
                    try {
                        return await releasePluginArtifacts(directories);
                    } catch {
                        return { status: 'failed' };
                    }
                }
                const read = await readBindingForRelease(directories);
                if (read.readFailed) {
                    return { status: 'read_failed' };
                }
                const record = read.record;
                const keys = [];
                if (record) {
                    if (isValidBindingKey(record.key)) keys.push(record.key);
                    const customKeys = Array.isArray(record.customKeys) ? record.customKeys : [];
                    for (const key of customKeys) {
                        if (isValidBindingKey(key) && !keys.includes(key)) keys.push(key);
                    }
                }
                if (keys.length === 0) {
                    // W10：无信封时不能仅凭“没有 keys”断言已清；先探测
                    // Custom 命名空间。仍有条目/无法读取 → read_failed，
                    // UI 不得宣称“已清理插件写入的 key”。
                    if (read.record === null) {
                        if (!hasCustomSourceEntries) return { status: 'read_failed' };
                        try {
                            const probe = await hasCustomSourceEntries(directories);
                            if (!probe || probe.known !== true || probe.present === true) {
                                return { status: 'read_failed' };
                            }
                        } catch {
                            return { status: 'read_failed' };
                        }
                    }
                    return { cleared: true };
                }
                if (!clearCustomSourceKey) return { cleared: false };
                try {
                    const normalized = normalizeCustomClearResult(
                        await clearCustomSourceKey(directories, keys),
                    );
                    return { cleared: normalized.cleared };
                } catch {
                    return { cleared: false };
                }
            });
            if (outcome.status === 'superseded') {
                sendJson(res, 200, { cleared: false, reason: 'superseded' });
                return;
            }
            if (outcome.status === 'read_failed') {
                sendJson(res, 200, { cleared: false, reason: 'read_failed' });
                return;
            }
            if (outcome.status === 'failed') {
                const failedPayload = { cleared: false };
                if (typeof outcome.reason === 'string') failedPayload.reason = outcome.reason;
                sendJson(res, 200, failedPayload);
                return;
            }
            if (outcome.cleared === true) {
                if (outcome.pendingOnly === true) {
                    if (attemptId !== null) {
                        rememberReleasedRelayAttempt(directories.root, attemptId);
                    }
                } else {
                    // 登录失效清理失败后，/release-custom-key 是契约允许的重试
                    // 清理入口：成功清掉插件自有 Custom 条目后必须把失效标记
                    // 的 customCleared 置真，否则后续 /status 仍报
                    // custom_cleared:false，UI 会把用户自配的第三方 URL 强清。
                    const marker = connectInvalidFor(directories.root);
                    if (marker !== null && marker.reason === LOGIN_INVALID_REASON) {
                        marker.customCleared = true;
                    }
                    if (attemptId === null) {
                        relayAttemptByRoot.set(directories.root, SUPERSEDED_ATTEMPT);
                    } else {
                        // 无论该 attempt 之前是否已登记，都记录墓碑：迟到的
                        // /apply-model（同一 attempt_id）必须被拒绝，不能重新写入。
                        rememberReleasedRelayAttempt(directories.root, attemptId);
                    }
                }
            }
            const payload = { cleared: outcome.cleared };
            if (outcome.cleared === true && outcome.pendingOnly === true) {
                payload.pending_only = true;
            }
            if (outcome.cleared === true
                && (isPlainObject(outcome.url) || outcome.pendingOnly === true)) {
                if (isPlainObject(outcome.url)) {
                    // 告诉 UI 服务器是否真的把磁盘上的 relay URL 清掉了：若磁盘 URL
                    // 已被其他标签页改成第三方/网关 base，matched=false 时绝不能让
                    // 旧标签页用陈旧快照覆盖它。
                    payload.url_cleared = outcome.url.changed === true;
                }
                try {
                    const latestSettings = await readSettingsCompat(directories);
                    const snapshot = clientSettingsSnapshot(latestSettings);
                    if (snapshot) Object.assign(payload, snapshot);
                } catch { /* snapshot optional */ }
            }
            sendJson(res, 200, payload);
        } catch (error) {
            sendError(res, error);
        }
    }

    // ===== POST /logout（B1 退出登录）=====
    // 同源写闸；先世代 +1（在途 start/approve/refresh 结果一律丢弃），再调网关
    // logout（Bearer 登录凭据）；无论远端成败都清本地两命名空间 + 内存会话。
    // 响应：{status:'logged_out', remote_revoked, local_cleared}。本地清理失败
    //（信封或 Custom key 任一未清）→ 502 logout_local_clear_failed 并保留失效
    // 标记：残留信封不得在 /status 重新显示 authorized。
    function normalizeClearResult(value) {
        if (isPlainObject(value)) {
            return {
                envelope: value.envelope === true,
                custom: value.custom === true,
                customUncertain: value.customUncertain === true,
            };
        }
        if (typeof value === 'boolean') {
            return { envelope: value, custom: value, customUncertain: false };
        }
        return { envelope: false, custom: false, customUncertain: false };
    }

    async function logoutHandler(req, res) {
        let logoutRoot = null;
        try {
            assertAllowedHost(req, allowedHosts);
            const directories = planRequireDirectories(req);
            assertSameOrigin(req);
            const root = directories.root;
            // 标记与 bump 在同一同步回合设置：从这一刻起，摘要路径在锁内复核
            // 就会看到「logout 进行中」。若只在 bump 之后某个 await 点设置，
            // 中间能插进一次摘要并成功发送。
            logoutRoot = root;
            beginLogout(root);
            bumpEpoch(root);
            revokeRelayRoot(root);
            relayAttemptByRoot.set(root, SUPERSEDED_ATTEMPT);
            // H11：同步摘除该 root 的连接会话与在途 start；任何正在 poll 的
            // approved 结果都会因会话身份/世代不符被丢弃（不落库、不报授权）。
            // 摘除前捕获已取到但尚未落盘的 approved 凭据：poll 与 logout 竞争时
            // writeApprovedFor 会丢弃取件，若不在这里撤销，用户以为已退出，网关
            // 侧仍有一条可经 /me/key 取 key 的有效凭据。
            const pendingSession = connectSessions.get(root) || null;
            const abandonedApproved = pendingSession && pendingSession.approved
                && typeof pendingSession.approved.loginCredential === 'string'
                && pendingSession.approved.loginCredential.length > 0
                ? pendingSession.approved.loginCredential
                : null;
            connectSessions.delete(root);
            connectStarting.delete(root);
            // 待复核的延迟失效同样作废：logout 已经把这条绑定的语义彻底改掉，
            // 留着它会让后续某次 /connect/status 收尾拿旧凭据去清一次。
            deferredInvalidation.delete(root);
            // 在**第一处 await 之前**同步捕获「正在进行的那次失效清理」。
            // 后面等远端撤销、读记录都会让出，那时 Map 里的条目可能已被
            // 清理方自己删掉——等到那时再读就什么都看不到，于是对已空的信封
            // 重清一次，把一次干净成功误报成 custom_cleared=false。
            const inFlightClearing = invalidationClearing.get(root) || null;
            // 本次退出之前这条登录是否已处在 login_invalidated 终态。有的话，
            // 后面「空信封 + Custom 归属未知」仍要保留标记（这次只是降级清理
            // 旗标）；没有的话，空信封＝从来没有过插件绑定，不能写永久标记。
            const priorMarker = connectInvalidFor(root);
            const priorLoginInvalid = priorMarker !== null
                && priorMarker.reason === LOGIN_INVALID_REASON;
            // 用三态读：读盘失败不能折叠成「没有信封凭据」——否则只撤销了
            // 未落盘的 approved，却对 UI 报 remote_revoked:true，信封里的凭据
            // 从未被撤销。
            const { readFailed: recordReadFailed, record } = await readBindingRecordDetailed(directories);
            // 撤销信封里的凭据 + logout 前刚取到但未落盘的 approved 凭据（去重）。
            // 并行撤销，避免两条 8 秒超时串行超过 UI 的 10 秒请求超时。
            // 全部撤销成功且信封确已读到才报 remote_revoked:true。
            const credentials = [];
            if (record && record.loginCredential) credentials.push(record.loginCredential);
            if (abandonedApproved && abandonedApproved !== (record && record.loginCredential)) {
                credentials.push(abandonedApproved);
            }
            let remoteRevoked = credentials.length > 0 && !recordReadFailed;
            if (credentials.length > 0) {
                const results = await Promise.allSettled(
                    // 包一层：注入的 logout 若非 async 并同步抛错，不能让整个
                    // logoutHandler 500 跳过本地清理。
                    credentials.map((credential) => Promise.resolve()
                        .then(() => gatewayClient.logout(credential))),
                );
                if (results.some((result) => result.status === 'rejected')) {
                    // 单条失败不阻止本地清理（门户 revoke-all 可兜底）。
                    remoteRevoked = false;
                }
            }
            let cleared = { envelope: false, custom: false };
            // 清盘时刻的信封快照（锁内重读）：null＝那一刻本来就没有绑定。
            // 判「要不要落永久失效标记」用它，而不是请求入口的 record——
            // 两者之间并发的另一笔 logout/清理会把信封删掉。
            let recordAtClear = null;
            if (clearBinding) {
                try {
                    // 若有条登录失效清理正在跑，先等它落定：它在锁内已经
                    // bump 过世代并开始清信封，此刻直接取锁会看到一个空信封，
                    // 判不出 Custom 归属，向 UI 报 custom_cleared=false ——
                    // UI 随即强清用户自配的第三方 URL/模型，那是用户的设置。
                    let inherited = null;
                    if (inFlightClearing) {
                        try {
                            inherited = await inFlightClearing;
                        } catch {
                            // 清理自身的失败不影响 logout 继续。
                        }
                    }
                    // 沿用的前提是「此刻仍然没有绑定」：清理结束到复用之间
                    // 可能已有另一笔登录写入了新绑定（例如用户退出后又立刻
                    // 授权）。沿用旧结论会报「已清」而新信封仍在，之后 /status
                    // 继续把它报成 authorized，用户以为退出成功。
                    let stillEmpty = false;
                    if (inherited && inherited.envelope && inherited.custom
                        && !inherited.customUncertain) {
                        // 必须要求「真正读到空」：readBindingRecordDetailed 把
                        // invalid（信封损坏）与 error（读盘失败）都折叠进
                        // readFailed，用它判「空」会把一个坏信封当成没有绑定，
                        // 于是复用一个已经不成立的结论。这里直接问状态四态。
                        // 用局部 try/catch 包住 await：同步注入的适配器可能同步
                        // 抛错，直接对返回值调 .catch 会跳过整段兜底清理。
                        let state = null;
                        if (readBindingState) {
                            try {
                                state = await readBindingState(directories);
                            } catch {
                                state = null;
                            }
                        }
                        stillEmpty = state !== null && state !== undefined
                            && state.status === 'empty';
                    }
                    if (stillEmpty) {
                        // 那次清理已经把信封与 Custom 都清干净了、且此后没有
                        // 新绑定：再清一次只会对着空信封判归属，得到
                        // customUncertain，等于把一次成功误报成不确定。
                        cleared = inherited;
                    } else {
                        // G9：logout 清理与在手的 approved/refresh/apply 串行，
                        // 避免清理期间又写入新记录。
                        //
                        // 锁内再读一次信封：clearBinding 判归属用的是它自己
                        // 看到的信封，与请求入口那次读取之间可能已有另一笔
                        // logout/失效清理把信封删掉。用入口快照判「本来有没有
                        // 绑定」会把这类并发退出误判成失效事件，落一个永久标记。
                        cleared = normalizeClearResult(
                            await withRootLock(root, async () => {
                                // logout 入口已撤销一次；锁内再撤销一次，覆盖在
                                // 入口与取得锁之间可能插入的映射激活。
                                revokeRelayRoot(root);
                                recordAtClear = await readBindingRecordFor(directories);
                                // 信封已空时判不出 Custom 归属。若同 root 刚刚确认
                                // 清干净（并发 logout 或先前的失效清理），且此刻仍
                                // 确实为空，直接复用结论：不能再对空信封重清一次，
                                // 把一次成功误报成 custom_cleared=false（UI 会强清
                                // 用户自己的 Custom URL/模型）。
                                const lastClean = recordAtClear === null
                                    ? lastCleanClearing.get(root)
                                    : null;
                                if (lastClean) {
                                    // 必须真正读到空（四态），读盘失败不能当成没有绑定。
                                    let state = null;
                                    if (readBindingState) {
                                        try {
                                            state = await readBindingState(directories);
                                        } catch {
                                            state = null;
                                        }
                                    }
                                    if (state && state.status === 'empty') return lastClean;
                                }
                                const outcome = normalizeClearResult(await clearBinding(directories));
                                if (outcome.envelope && outcome.custom && !outcome.customUncertain) {
                                    lastCleanClearing.set(root, outcome);
                                } else {
                                    lastCleanClearing.delete(root);
                                }
                                return outcome;
                            }),
                        );
                    }
                } catch {
                    // 清理异常＝本次结果未知：旧结论也不能再代表当前绑定，作废。
                    lastCleanClearing.delete(root);
                    cleared = { envelope: false, custom: false };
                }
            }
            connectSessions.delete(root);
            connectStarting.delete(root);
            if (!cleared.envelope || !cleared.custom) {
                // 持久失效标记：残封信封不得在 /status 回 authorized（直到新登录）。
                markConnectInvalid(
                    root,
                    Number.POSITIVE_INFINITY,
                    LOGIN_INVALID_REASON,
                    false,
                    cleared.custom && !cleared.customUncertain,
                );
                throw logoutLocalClearFailed();
            }
            if (cleared.customUncertain) {
                const priorCustomCleared = priorMarker !== null
                    && priorMarker.reason === LOGIN_INVALID_REASON
                    && priorMarker.customCleared === true;
                if (priorCustomCleared) {
                    // 之前那次失效清理已确认插件自有 Custom 条目清干净了。
                    // 此刻信封为空、只剩用户自己的条目 → 归属“未知”是伪命题：
                    // 没有待清的东西，不能把已确认的结论降级成 custom_cleared=false
                    // （那会让 UI 恢复「每次重绘强清用户配置」的自锁）。原样
                    // 保留已有标记。
                    //
                    // 注入 readBindingState 且锁内确有 lastCleanClearing 时，上面的
                    // 复用分支已提前返回，本分支到不了；它只在未注入 readBindingState
                    // （旧适配器/测试）或带外删除信封、无可复用结论时兜底。
                    markConnectInvalid(
                        root,
                        Number.POSITIVE_INFINITY,
                        LOGIN_INVALID_REASON,
                        true,
                        true,
                    );
                } else if (priorLoginInvalid || recordAtClear !== null) {
                    // W10：Custom 归属无法确认。保留持久失效标记，让 /status 在
                    // 页面刷新/其他标签中也继续要求清理；响应仍报告本地已退出，
                    // 但 custom_cleared=false，UI 强制清空 Custom URL。
                    //
                    // 只在「本来就有这条登录」时保留：清盘那一刻有信封，或本次
                    // 之前已是 login_invalidated（失效事件早已落地，这次只是
                    // 降级清理旗标）。清盘时本来就没有信封、也没有既有事件＝从来
                    // 没有过插件绑定，此时写永久标记只会让 /status 永远停在
                    // invalid，UI 按 custom_cleared=false 反复清空用户自己的
                    // Custom 配置——一次退出变成永久自锁。
                    //
                    // 注入 readBindingState 且锁内确有 lastCleanClearing 时，上面的
                    // 复用分支会提前返回，本分支只在未注入 readBindingState（旧适配器
                    // /测试）、带外删除信封且无可复用结论，或清盘时仍有信封时到达。
                    markConnectInvalid(
                        root,
                        Number.POSITIVE_INFINITY,
                        LOGIN_INVALID_REASON,
                        true,
                        false,
                    );
                } else {
                    connectInvalid.delete(root);
                    loginProbeAt.delete(root);
                }
            } else {
                connectInvalid.delete(root);
                loginProbeAt.delete(root);
            }
            sendJson(res, 200, {
                status: 'logged_out',
                remote_revoked: remoteRevoked,
                local_cleared: true,
                // customUncertain 且此前已确认清干净时按已清报告（见上），
                // 与实际持久标记的旗标保持一致。
                custom_cleared: !cleared.customUncertain || (
                    priorMarker !== null
                    && priorMarker.reason === LOGIN_INVALID_REASON
                    && priorMarker.customCleared === true
                ),
            });
        } catch (error) {
            sendError(res, error);
        } finally {
            // 只释放自己这一次：并发两次 logout 时，先完成的那次若清掉共享
            // 布尔，另一个仍在等远端撤销时新摘要就会被放行。
            if (logoutRoot !== null) endLogout(logoutRoot);
        }
    }

    // ===== POST /apply-model（B3 模型接入确认）=====
    // 用户在 UI 确认弹窗里同意选择该模型后调用：服务端只写 ST Custom 源读取的
    // api_key_custom（当前信封里的网关 key），从不写 chat source / custom_url /
    // custom_model（这三项由 UI 在确认后自行写入，失败时回滚）。写失败 → 502
    // 固定错误，不报告接入成功（fail-closed）。S6：每 root 限频 10 次/分（可配），
    // 写前必须已有信封（未授权 → 409），严格 body 白名单在限频之后执行。
    async function applyModelHandler(req, res) {
        let snapshotDirectories = null;
        try {
            assertAllowedHost(req, allowedHosts);
            const directories = planRequireDirectories(req);
            snapshotDirectories = directories;
            assertSameOrigin(req);
            const root = directories.root;
            const requestSeq = (applyRequestSeqByRoot.get(root) || 0) + 1;
            applyRequestSeqByRoot.set(root, requestSeq);
            try { await reconcileRelayMapping(directories); } catch { /* best effort */ }
            const record = await resolveBindingRecordFor(directories);
            takeApplyToken(root);
            const epochAtStart = epochFor(root);
            const rawBody = await readPlanBody(req, APPLY_MODEL_BODY_MAX, invalidApplyModelRequest);
            const { model, attemptId: clientAttemptId } = validateApplyModelBody(rawBody);
            // 读 body 期间 logout / 登录失效 / 新 approved：不再写 Custom key
            // （避免把已退出或上一账号的 key 重新激活到 ST Custom 源）。
            if (epochFor(root) !== epochAtStart) throw bindingConflict();
            // G9：锁内重读信封、写前复核 credential/epoch、写 Custom、写后复核。
            // G1：写入值一律取锁内重新读到的信封 key，不用请求开始时捕获的 key。
            // 三协议发送：face 与目标只由服务端按模型可见面 ∩ 门控求值。
            const outcome = await withRootLock(root, async () => {
                if (epochFor(root) !== epochAtStart) {
                    return { kind: 'conflict' };
                }
                const releaseBarrier = unconditionalReleaseBarrierByRoot.get(root);
                if (typeof releaseBarrier === 'number' && requestSeq <= releaseBarrier) {
                    if (clientAttemptId) {
                        rememberReleasedRelayAttempt(root, clientAttemptId);
                        if (!(await persistReleasedAttempt(directories, clientAttemptId))) {
                            return { kind: 'write_partial' };
                        }
                    }
                    return { kind: 'attempt_released' };
                }
                // 更早进入处理器但更晚到达锁的迟到请求不得覆盖较新接入（无论
                // 是否携带 attempt_id）；新发起的接入序号更高，仍可正常覆盖。
                const knownAttempt = relayAttemptByRoot.get(root);
                const knownSeq = relayAttemptSeqByRoot.get(root);
                if (typeof knownSeq === 'number' && knownSeq > requestSeq) {
                    if (clientAttemptId && knownAttempt !== clientAttemptId) {
                        rememberReleasedRelayAttempt(root, clientAttemptId);
                        if (!(await persistReleasedAttempt(directories, clientAttemptId))) {
                            return { kind: 'write_partial' };
                        }
                    }
                    return { kind: 'attempt_released' };
                }
                if (clientAttemptId && isReleasedRelayAttempt(root, clientAttemptId)) {
                    return { kind: 'attempt_released' };
                }
                let current = await readBindingRecordFor(directories);
                if (!current || current.loginCredential !== record.loginCredential) {
                    return { kind: 'conflict' };
                }
                if (clientAttemptId && Array.isArray(current.releasedAttempts)
                    && current.releasedAttempts.includes(clientAttemptId)) {
                    rememberReleasedRelayAttempt(root, clientAttemptId);
                    return { kind: 'attempt_released' };
                }
                const usable = relayUsableFaces();
                const selection = await fetchModelForSelection(current, model);
                if (selection.unauthorized) {
                    const invalidation = await handleModelCatalogUnauthorizedLocked(
                        directories, current.loginCredential, epochAtStart,
                    );
                    if (invalidation === 'conflict') throw bindingConflict();
                    if (invalidation === true || invalidation === 'read_failed') throw loginInvalid();
                    throw bindingConflict();
                }
                const modelItem = selection.item;
                if (epochFor(root) !== epochAtStart || isLogoutInFlight(root)) {
                    return { kind: 'conflict' };
                }
                const face = chooseFaceForModel(modelItem, usable);
                if (!face) {
                    // 非 chat 模型在固定端口未绑定时按契约返回 503，而不是误报
                    // “模型没有可用 face”；未验证/未挂载面仍是 422 前置拒绝。
                    const declared = modelItem && Array.isArray(modelItem.protocol_faces)
                        ? modelItem.protocol_faces
                        : [];
                    const nonChatDeclared = !declared.includes('chat')
                        && (declared.includes('anthropic') || declared.includes('responses'));
                    if (nonChatDeclared && (!relayRuntime || relayRuntime.isListening() !== true)) {
                        return { kind: 'relay_unavailable' };
                    }
                    return { kind: 'precondition' };
                }
                const settings = await readSettingsCompat(directories);
                if (epochFor(root) !== epochAtStart || isLogoutInFlight(root)) {
                    return { kind: 'conflict' };
                }
                if (face === 'chat') {
                    if (!settings.readable || settings.customUrl !== GATEWAY_CUSTOM_BASE_URL) {
                        return {
                            kind: 'target_mismatch',
                            settingsChanged: true,
                            settingsSnapshot: clientSettingsSnapshot(settings),
                        };
                    }
                    // chat 写入同样登记本次接入令牌，供界面取消/失败时用
                    // /release-custom-key 的 attempt_id 栅栏防止误删较新接入的 key。
                    const attemptId = clientAttemptId || crypto.randomBytes(16).toString('base64url');
                    const previousAttempt = relayAttemptByRoot.get(root);
                    const previousAttemptSeq = relayAttemptSeqByRoot.get(root);
                    const rollbackAttempt = () => {
                        if (relayAttemptByRoot.get(root) !== attemptId) return;
                        if (previousAttempt === undefined) relayAttemptByRoot.delete(root);
                        else relayAttemptByRoot.set(root, previousAttempt);
                        if (previousAttemptSeq === undefined) relayAttemptSeqByRoot.delete(root);
                        else relayAttemptSeqByRoot.set(root, previousAttemptSeq);
                    };
                    relayAttemptByRoot.set(root, attemptId);
                    relayAttemptSeqByRoot.set(root, requestSeq);
                    let working = current;
                    // 从 relay 模式切回 chat：先撤销映射并按归属清理 relay 条目与
                    // relay_ownership，再写网关 key。
                    if (current.relayOwnership) {
                        if (!cleanupPluginArtifacts) {
                            rollbackAttempt();
                            return { kind: 'conflict' };
                        }
                        let cleaned;
                        try {
                            cleaned = await cleanupPluginArtifacts(directories, current, {
                                clearUrl: false,
                                clearOwnership: true,
                            });
                        } catch {
                            rollbackAttempt();
                            return { kind: 'write_partial' };
                        }
                        if (!cleaned || cleaned.ok !== true) {
                            rollbackAttempt();
                            return { kind: 'write_partial' };
                        }
                        revokeRelayRoot(root);
                        if (epochFor(root) !== epochAtStart || isLogoutInFlight(root)) {
                            rollbackAttempt();
                            return { kind: 'write_partial' };
                        }
                        const afterClean = await readBindingRecordFor(directories);
                        if (!afterClean || afterClean.loginCredential !== current.loginCredential) {
                            rollbackAttempt();
                            return { kind: 'conflict' };
                        }
                        working = afterClean;
                    } else {
                        revokeRelayRoot(root);
                    }
                    if (!writeCustomSourceKey) {
                        rollbackAttempt();
                        return {
                            kind: 'normalized',
                            normalized: {
                                ok: false, conflict: false, known: true,
                                customWritten: false, envelopeWritten: false,
                            },
                        };
                    }
                    let normalized;
                    try {
                        normalized = normalizeCustomWriteResult(await writeCustomSourceKey(
                            directories,
                            working.key,
                            {
                                expectedLoginCredential: working.loginCredential,
                                attemptId,
                            },
                        ));
                    } catch {
                        return {
                            kind: 'normalized',
                            normalized: {
                                ok: false, conflict: false, known: false,
                                customWritten: null, envelopeWritten: null,
                            },
                        };
                    }
                    if (normalized.conflict) {
                        if (normalized.known === true
                            && normalized.customWritten === false
                            && normalized.envelopeWritten === false) {
                            rollbackAttempt();
                        }
                        return { kind: 'normalized', normalized };
                    }
                    if (!normalized.ok) {
                        if (normalized.known === true
                            && normalized.customWritten === false
                            && normalized.envelopeWritten === false) {
                            rollbackAttempt();
                        }
                        return { kind: 'normalized', normalized };
                    }
                    if (epochFor(root) !== epochAtStart) {
                        return {
                            kind: 'normalized',
                            normalized: {
                                ok: false, conflict: true, known: normalized.known,
                                customWritten: normalized.customWritten,
                                envelopeWritten: normalized.envelopeWritten,
                            },
                        };
                    }
                    const after = await readBindingRecordFor(directories);
                    if (!after || after.loginCredential !== working.loginCredential
                        || after.key !== working.key) {
                        return {
                            kind: 'normalized',
                            normalized: {
                                ok: false, conflict: true, known: normalized.known,
                                customWritten: normalized.customWritten,
                                envelopeWritten: normalized.envelopeWritten,
                            },
                        };
                    }
                    // 写 Custom 期间另一标签页可能把 URL 改成第三方：必须重读
                    // settings 复核 chat 网关模式，漂移时立刻删除刚写入的插件
                    // key 并按 settings_changed 失败，不能让 key 留在第三方 URL 下。
                    let latestSettings = null;
                    try {
                        latestSettings = await readSettingsCompat(directories);
                    } catch {
                        latestSettings = null;
                    }
                    if (!latestSettings || latestSettings.readable !== true
                        || latestSettings.customUrl !== GATEWAY_CUSTOM_BASE_URL) {
                        let cleaned = false;
                        if (typeof cleanupPluginArtifacts === 'function') {
                            try {
                                const cleanup = await cleanupPluginArtifacts(directories, after, {
                                    clearUrl: false,
                                    clearOwnership: true,
                                });
                                cleaned = !!(cleanup && cleanup.ok === true);
                            } catch {
                                cleaned = false;
                            }
                        }
                        return {
                            kind: 'settings_changed',
                            cleaned,
                            settingsSnapshot: clientSettingsSnapshot(latestSettings),
                        };
                    }
                    return { kind: 'normalized', normalized };
                }
                // 非 chat 面只做 prepare：不写 api_key_custom、不要求当前 URL 等于目标。
                if (!relayRuntime || relayRuntime.isListening() !== true) {
                    return { kind: 'relay_unavailable' };
                }
                if (!relayPreconditionsOk(settings)) return { kind: 'precondition' };
                if (!usable.includes(face)) return { kind: 'precondition' };
                if (current.relayOwnership && current.relayOwnership.pending) {
                    const pending = current.relayOwnership.pending;
                    // 仅 prepare 留下、尚未写任何凭据的 pending（newFingerprint 为空），
                    // 且当前 settings URL 已不指向该 pending 目标：视为 stale，可在
                    // 用户显式重试 /apply-model 时先清 pending 再重新 prepare。
                    // 已持久化 pending（URL 已匹配）或已写凭据的 pending 一律拒绝。
                    const preparedAt = relayPrepareAt.get(root);
                    const staleByAge = typeof preparedAt !== 'number'
                        || (now() - preparedAt) >= RELAY_STALE_PREPARE_MS;
                    const stalePrepare = pending.newFingerprint === null
                        && settings.customUrl !== pending.targetBaseUrl
                        && staleByAge
                        && typeof clearRelayPendingOwnership === 'function';
                    if (!stalePrepare) return { kind: 'precondition' };
                    let cleared;
                    try {
                        cleared = await clearRelayPendingOwnership(
                            directories, current.loginCredential,
                        );
                    } catch {
                        return { kind: 'write_partial' };
                    }
                    if (!cleared || cleared.ok !== true) return { kind: 'write_partial' };
                    relayPrepareAt.delete(root);
                    relayAttemptByRoot.delete(root);
                    current = await readBindingRecordFor(directories);
                    if (!current || current.loginCredential !== record.loginCredential) {
                        return { kind: 'conflict' };
                    }
                    if (current.relayOwnership && current.relayOwnership.pending) {
                        return { kind: 'precondition' };
                    }
                }
                const pre = classifyCustomPreState
                    ? await classifyCustomPreState(directories, current)
                    : { ok: false };
                if (!pre || pre.ok !== true || (pre.state !== 'empty' && pre.state !== 'plugin')) {
                    return { kind: 'precondition' };
                }
                const allowedPrepareUrl = settings.customUrl === ''
                    || settings.customUrl === GATEWAY_CUSTOM_BASE_URL
                    || relayTargetUrls(current.relayOwnership).includes(settings.customUrl)
                    || (current.relayOwnership === null && isKnownRelayBaseUrl(settings.customUrl));
                if (!allowedPrepareUrl) {
                    return { kind: 'precondition' };
                }
                const targetBaseUrl = relayRuntime.baseUrlForFace(face);
                if (typeof targetBaseUrl !== 'string' || !prepareRelayOwnership) {
                    return { kind: 'precondition' };
                }
                // prepare 前重读 settings：模型目录查询/前置态读取期间另一标签页
                // 可能改了 URL/model；与最初读到的值不一致时按 settings_changed
                // 中止，并把服务器观测到的磁盘值作为快照返回给 UI 比对/对齐。
                let latestPrepareSettings = null;
                try {
                    latestPrepareSettings = await readSettingsCompat(directories);
                } catch {
                    latestPrepareSettings = null;
                }
                if (epochFor(root) !== epochAtStart || isLogoutInFlight(root)) {
                    return { kind: 'conflict' };
                }
                if (!latestPrepareSettings || latestPrepareSettings.readable !== true
                    || !relayPreconditionsOk(latestPrepareSettings)
                    || latestPrepareSettings.customUrl !== settings.customUrl
                    || latestPrepareSettings.customModel !== settings.customModel) {
                    const settingsSnapshot = clientSettingsSnapshot(latestPrepareSettings);
                    const cleanup = await cleanupRelayDriftArtifacts(
                        directories, current, latestPrepareSettings,
                    );
                    if (!cleanup.ok) {
                        return {
                            kind: 'settings_changed',
                            cleaned: false,
                            activeCleanupFailed: cleanup.needed === true,
                            settingsSnapshot,
                        };
                    }
                    return {
                        kind: 'settings_changed',
                        cleaned: true,
                        settingsSnapshot,
                    };
                }
                // 客户端可预先生成 attempt_id，使响应丢失/超时后的清理也能
                // 精确栅栏到本次接入；未提供时由服务端生成。必须在写 pending
                // 之前登记，才能覆盖 prepare 部分写入/响应丢失后的清理。
                const attemptId = clientAttemptId || crypto.randomBytes(16).toString('base64url');
                const previousAttempt = relayAttemptByRoot.get(root);
                const previousAttemptSeq = relayAttemptSeqByRoot.get(root);
                const rollbackAttempt = () => {
                    if (relayAttemptByRoot.get(root) !== attemptId) return;
                    if (previousAttempt === undefined) relayAttemptByRoot.delete(root);
                    else relayAttemptByRoot.set(root, previousAttempt);
                    if (previousAttemptSeq === undefined) relayAttemptSeqByRoot.delete(root);
                    else relayAttemptSeqByRoot.set(root, previousAttemptSeq);
                };
                relayAttemptByRoot.set(root, attemptId);
                relayAttemptSeqByRoot.set(root, requestSeq);
                let prepared;
                try {
                    prepared = await prepareRelayOwnership(directories, {
                        face,
                        targetBaseUrl,
                        expectedLoginCredential: current.loginCredential,
                        attemptId,
                    });
                } catch {
                    return { kind: 'write_partial' };
                }
                if (!prepared || prepared.ok !== true) {
                    if (prepared && prepared.reason === 'conflict') {
                        rollbackAttempt();
                        return { kind: 'conflict' };
                    }
                    if (prepared && prepared.partial === true) return { kind: 'write_partial' };
                    rollbackAttempt();
                    return { kind: 'write_failed' };
                }
                // prepare 已写入 pending；期间 logout/epoch 变化不能再报成功，
                // 否则 UI 会把 relay URL 落盘到已退出的配置上。
                if (epochFor(root) !== epochAtStart || isLogoutInFlight(root)) {
                    return { kind: 'write_partial' };
                }
                // 写 pending 期间另一标签页可能改了 settings：写前读到的快照
                // 已不新鲜，必须写后重读核对；漂移时立即取消本次刚写入的
                // pending 并按 settings_changed 中止，绝不把旧快照当新鲜基线
                // 返回给 UI 覆盖磁盘上的新设置。
                let postPrepareSettings = null;
                try {
                    postPrepareSettings = await readSettingsCompat(directories);
                } catch {
                    postPrepareSettings = null;
                }
                if (epochFor(root) !== epochAtStart || isLogoutInFlight(root)) {
                    return { kind: 'write_partial' };
                }
                if (!postPrepareSettings || postPrepareSettings.readable !== true
                    || !relayPreconditionsOk(postPrepareSettings)
                    || postPrepareSettings.customUrl !== latestPrepareSettings.customUrl
                    || postPrepareSettings.customModel !== latestPrepareSettings.customModel) {
                    const settingsSnapshot = clientSettingsSnapshot(postPrepareSettings);
                    const needsActiveCleanup = relaySettingsDriftNeedsCleanup(
                        current, postPrepareSettings,
                    );
                    if (needsActiveCleanup) {
                        revokeRelayRoot(root);
                        let pendingCleared = false;
                        if (typeof clearRelayPendingOwnership === 'function') {
                            try {
                                const clearedPending = await clearRelayPendingOwnership(
                                    directories, current.loginCredential, attemptId,
                                );
                                pendingCleared = !!(clearedPending
                                    && clearedPending.ok === true
                                    && clearedPending.cleared === true);
                            } catch { pendingCleared = false; }
                        }
                        let latestRecord = null;
                        try {
                            latestRecord = await readBindingRecordFor(directories);
                        } catch { latestRecord = null; }
                        let activeCleaned = false;
                        if (latestRecord && typeof cleanupPluginArtifacts === 'function') {
                            try {
                                const result = await cleanupPluginArtifacts(
                                    directories, latestRecord,
                                    { clearUrl: true, clearOwnership: true },
                                );
                                activeCleaned = !!(result && result.ok === true);
                            } catch { activeCleaned = false; }
                        }
                        if (!activeCleaned) {
                            return {
                                kind: 'settings_changed',
                                cleaned: false,
                                activeCleanupFailed: true,
                                settingsSnapshot,
                            };
                        }
                        rememberReleasedRelayAttempt(root, attemptId);
                        relayAttemptByRoot.set(root, SUPERSEDED_ATTEMPT);
                        relayPrepareAt.delete(root);
                        const tombstoneOk = pendingCleared
                            ? true
                            : await persistReleasedAttempt(directories, attemptId);
                        return {
                            kind: 'settings_changed',
                            cleaned: tombstoneOk,
                            settingsSnapshot,
                        };
                    }
                    let clearedPending = null;
                    if (typeof clearRelayPendingOwnership === 'function') {
                        try {
                            clearedPending = await clearRelayPendingOwnership(
                                directories, current.loginCredential, attemptId,
                            );
                        } catch { clearedPending = null; }
                    }
                    if (!clearedPending || clearedPending.ok !== true
                        || clearedPending.cleared !== true) {
                        // 没有 active relay 凭据暴露在第三方 URL 下：仅 pending
                        // 清理失败按 settings_changed（cleaned:false）返回，UI
                        // 保留 active 映射且不得升级为全量清理。
                        return {
                            kind: 'settings_changed',
                            cleaned: false,
                            settingsSnapshot,
                        };
                    }
                    rememberReleasedRelayAttempt(root, attemptId);
                    relayAttemptByRoot.set(root, SUPERSEDED_ATTEMPT);
                    relayPrepareAt.delete(root);
                    return {
                        kind: 'settings_changed',
                        cleaned: true,
                        settingsSnapshot,
                    };
                }
                relayPrepareAt.set(root, now());
                return {
                    kind: 'prepared',
                    face,
                    base_url: targetBaseUrl,
                    attempt_id: attemptId,
                    settingsSnapshot: {
                        custom_url: postPrepareSettings.customUrl,
                        custom_model: postPrepareSettings.customModel,
                    },
                };
            });
            // H5：冲突只有“可证明完全未写”（known 且 custom/envelope 都 false）
            // 才能按 409 让 UI 安全回滚 URL；只要已知任一写入或结果未知，按 partial 502。
            // 注意 Custom 写失败后的归属回滚可能已把本次 attempt_id 透传写入信封
            // （适配器仍报 envelopeWritten:false）；该子例不改变错误映射，但内存
            // 令牌回滚不代表信封里没有记录该 attempt_id。
            if (outcome.kind === 'target_mismatch') {
                const extra = outcome.settingsChanged === true
                    ? { settings_changed: true }
                    : undefined;
                if (extra && outcome.settingsSnapshot) Object.assign(extra, outcome.settingsSnapshot);
                throw customTargetMismatch(extra);
            }
            if (outcome.kind === 'attempt_released') throw attemptReleased();
            if (outcome.kind === 'settings_changed') {
                const extra = { settings_changed: true };
                if (outcome.settingsSnapshot) Object.assign(extra, outcome.settingsSnapshot);
                if (outcome.activeCleanupFailed === true) {
                    extra.active_cleanup_failed = true;
                }
                if (outcome.cleaned === false) {
                    throw customSourceWritePartial(extra);
                }
                throw customSettingsChanged(extra);
            }
            if (outcome.kind === 'conflict') throw bindingConflict();
            if (outcome.kind === 'precondition') throw relayPreconditionFailed();
            if (outcome.kind === 'relay_unavailable') throw relayUnavailable();
            if (outcome.kind === 'write_partial') throw customSourceWritePartial();
            if (outcome.kind === 'write_failed') throw customSourceWriteFailed();
            if (outcome.kind === 'prepared') {
                sendJson(res, 200, {
                    status: 'prepared',
                    model,
                    face: outcome.face,
                    base_url: outcome.base_url,
                    attempt_id: outcome.attempt_id,
                    settings_snapshot: outcome.settingsSnapshot,
                });
                return;
            }
            const normalized = outcome.normalized;
            if (normalized.conflict) {
                const fullyUnwritten = normalized.known === true
                    && normalized.customWritten === false
                    && normalized.envelopeWritten === false;
                if (fullyUnwritten) throw bindingConflict();
                throw customSourceWritePartial();
            }
            if (!normalized.ok) {
                if (normalized.known === true
                    && normalized.customWritten === false
                    && normalized.envelopeWritten === false) {
                    throw customSourceWriteFailed();
                }
                throw customSourceWritePartial();
            }
            sendJson(res, 200, { status: 'applied', model });
        } catch (error) {
            // 写面冲突（logout/重绑/epoch 变化/登录失效/attempt 已取消）统一
            // 409 not_connected；额外标记 binding_changed 供 UI 判断不能用旧快照
            // 回滚（重绑后旧 relay 快照恢复会在新绑定上重新 prepare/sync，覆盖
            // 新账号配置）。
            if (error instanceof GatewayError && error.status === 409
                && error.code === 'not_connected') {
                error.extra = { ...(error.extra || {}), binding_changed: true };
            }
            if (error instanceof GatewayError && error.extra
                && (error.extra.settings_changed === true
                    || error.extra.binding_changed === true)
                && !Object.hasOwn(error.extra, 'current_custom_url')
                && snapshotDirectories !== null) {
                try {
                    const latestSettings = await readSettingsCompat(snapshotDirectories);
                    const snapshot = clientSettingsSnapshot(latestSettings);
                    if (snapshot) error.extra = { ...error.extra, ...snapshot };
                } catch { /* snapshot optional */ }
            }
            sendError(res, error);
        }
    }

    // ===== POST /relay-sync：非 chat 中继凭据唯一对外 HTTP 写路由 =====
    async function relaySyncHandler(req, res) {
        let root = null;
        let started = false;
        let skipFinalRevoke = false;
        try {
            assertAllowedHost(req, allowedHosts);
            const directories = planRequireDirectories(req);
            assertSameOrigin(req);
            root = directories.root;
            takeRelaySyncToken(root);
            const syncBody = await readOptionalRelaySyncBody(req);
            started = true;
            const startEpoch = epochFor(root);
            await withRootLock(root, async () => {
                let targetBaseUrlForFailure = null;
                let baselineSettings = null;
                let failureCleanupAttempted = false;
                let pendingTransitionForFailure = false;
                let pendingTargetBaseUrlForFailure = null;
                let preserveActiveMapping = false;
                let transitioningToPending = false;
                try {
                    if (epochFor(root) !== startEpoch || isLogoutInFlight(root)) {
                        // 尚未做任何写入：绑定已变（例如同账号重连已恢复新映射）
                        // 或 logout 已撤销；不得在这里/外层 catch 再撤销新映射。
                        skipFinalRevoke = true;
                        throw bindingConflict();
                    }
                    let current = await resolveBindingRecordFor(directories);
                    if (syncBody.attemptId !== null) {
                        const knownAttempt = relayAttemptByRoot.get(root);
                        const released = isReleasedRelayAttempt(root, syncBody.attemptId)
                            || (Array.isArray(current.releasedAttempts)
                                && current.releasedAttempts.includes(syncBody.attemptId));
                        if (released
                            || (knownAttempt !== undefined && knownAttempt !== syncBody.attemptId)
                            || current.attemptId !== syncBody.attemptId) {
                            // 迟到的旧 attempt 同步：不得覆盖/轮换较新接入的凭据。
                            skipFinalRevoke = true;
                            throw bindingConflict();
                        }
                    }
                    // 归属核对放在 attempt 校验之后：迟到的旧 attempt 不得在
                    // 核对过程中触发清理/撤销，也不得因 settings 不可读被误处理。
                    try { await reconcileRelayMappingLocked(directories); } catch { /* best effort */ }
                    // 核对可能按归属清理/撤销映射或改写信封，重新读取当前绑定。
                    current = await resolveBindingRecordFor(directories);
                    if (syncBody.attemptId !== null
                        && (isReleasedRelayAttempt(root, syncBody.attemptId)
                            || current.attemptId !== syncBody.attemptId
                            || (Array.isArray(current.releasedAttempts)
                                && current.releasedAttempts.includes(syncBody.attemptId)))) {
                        skipFinalRevoke = true;
                        throw bindingConflict();
                    }
                    const settings = await readSettingsCompat(directories);
                    baselineSettings = settings;
                    const ownership = current.relayOwnership;
                    const pending = ownership && ownership.pending ? ownership.pending : null;
                    let face;
                    let targetBaseUrl;
                    let pendingTransition = false;
                    let noAttemptPendingConfirm = false;
                    if (pending) {
                        // active + pending 且 settings 仍指向 active base：这是另一
                        // 标签页 prepare 了新面但尚未持久化 URL 的过渡态。按 active
                        // 目标做非破坏性幂等确认，不能把 active URL 当漂移清理掉。
                        if (ownership.active && ownership.face && ownership.baseUrl
                            && (pending.face !== ownership.face
                                || pending.targetBaseUrl !== ownership.baseUrl)
                            && settings.readable === true
                            && settings.customUrl === ownership.baseUrl) {
                            face = ownership.face;
                            targetBaseUrl = ownership.baseUrl;
                            pendingTransition = true;
                            pendingTransitionForFailure = true;
                            pendingTargetBaseUrlForFailure = pending.targetBaseUrl;
                        } else if (syncBody.attemptId === null
                            && !pending.newFingerprint
                            && current.attemptId !== ''
                            && ownership.active && ownership.face && ownership.baseUrl
                            && pending.face === ownership.face
                            && pending.targetBaseUrl === ownership.baseUrl
                            && settings.readable === true
                            && settings.customUrl === ownership.baseUrl) {
                            // 同面同目标的 prepare-only pending（例如同面换模型）：
                            // 状态刷新触发的无 attempt 同步只做 active 幂等确认，
                            // 不消费另一接入流程的 pending。
                            face = ownership.face;
                            targetBaseUrl = ownership.baseUrl;
                            noAttemptPendingConfirm = true;
                        } else {
                            face = pending.face;
                            targetBaseUrl = pending.targetBaseUrl;
                        }
                    } else if (ownership && ownership.active && ownership.face && ownership.baseUrl) {
                        face = ownership.face;
                        targetBaseUrl = ownership.baseUrl;
                    } else {
                        // 无归属时保持旧错误优先级：先报中继不可用/面无可用/依赖缺失，
                        // 再按前置拒绝；此分支没有插件 relay 凭据可清理。
                        if (!relayRuntime || relayRuntime.isListening() !== true) {
                            throw relayUnavailable();
                        }
                        const noOwnershipUsable = relayUsableFaces();
                        if (noOwnershipUsable.length === 0) throw relayPreconditionFailed();
                        if (!writeRelayCredential) throw relayUnavailable();
                        throw relayPreconditionFailed();
                    }
                    targetBaseUrlForFailure = targetBaseUrl;
                    if (pending && syncBody.attemptId === null
                        && current.attemptId !== ''
                        && !pendingTransition && !noAttemptPendingConfirm
                        && relayPreconditionsOk(settings)
                        && settings.customUrl === pending.targetBaseUrl) {
                        // 无 attempt 的状态同步不得消费另一接入流程已落盘的
                        // pending（否则会轮换掉对方凭据并换新 attempt_id，使
                        // 其带 attempt 的提交 409）。保留 active 凭据/映射/pending，
                        // 按绑定冲突让状态同步对齐磁盘，由携带 attempt_id 的
                        // 接入流程完成提交。无 attempt_id 的历史/遗留 pending
                        // 没有可被抢占的接入令牌，仍允许旧轮换语义。
                        preserveActiveMapping = true;
                        throw bindingConflict();
                    }
                    if (!relayRuntime || relayRuntime.isListening() !== true) {
                        throw relayUnavailable();
                    }
                    const usable = relayUsableFaces();
                    if (usable.length === 0) throw relayPreconditionFailed();
                    if (!writeRelayCredential) throw relayUnavailable();
                    if (!relayPreconditionsOk(settings)
                        || settings.customUrl !== targetBaseUrl) {
                        throw relayPreconditionFailed();
                    }
                    if (!usable.includes(face)
                        || relayRuntime.baseUrlForFace(face) !== targetBaseUrl) {
                        throw relayPreconditionFailed();
                    }
                    const selection = await fetchModelForSelection(current, settings.customModel);
                    if (selection.unauthorized) {
                        const invalidation = await handleModelCatalogUnauthorizedLocked(
                            directories, current.loginCredential, startEpoch,
                        );
                        if (invalidation === 'conflict') throw bindingConflict();
                        if (invalidation === true || invalidation === 'read_failed') throw loginInvalid();
                        throw bindingConflict();
                    }
                    const modelItem = selection.item;
                    if (!modelItem || !Array.isArray(modelItem.protocol_faces)
                        || !modelItem.protocol_faces.includes(face)) {
                        throw relayPreconditionFailed();
                    }
                    const pre = classifyCustomPreState
                        ? await classifyCustomPreState(directories, current)
                        : { ok: false };
                    if (!pre || pre.ok !== true || (pre.state !== 'empty' && pre.state !== 'plugin')) {
                        throw relayPreconditionFailed();
                    }
                    // 模型目录查询/前置态读取可能等待较久：写凭据前重读 settings，
                    // 防止期间 URL/模型/注入设置被改成第三方或失效后仍用旧快照提交。
                    const latestSettings = await readSettingsCompat(directories);
                    if (!relayPreconditionsOk(latestSettings)
                        || latestSettings.customUrl !== targetBaseUrl
                        || latestSettings.customModel !== settings.customModel) {
                        throw relayPreconditionFailed();
                    }
                    if (epochFor(root) !== startEpoch || isLogoutInFlight(root)) {
                        skipFinalRevoke = true;
                        throw bindingConflict();
                    }
                    // 幂等：无 pending，或处于 active+pending 过渡态且 URL 仍指向
                    // active base；内存映射指纹/身份、信封 active 与 Custom 唯一条目
                    // 全部一致时幂等返回，不重写 secret/不破坏 pending。
                    if (!pending || pendingTransition || noAttemptPendingConfirm) {
                        let mappingConsistent = false;
                        if (typeof relayRuntime.getMappingInfo === 'function') {
                            const info = relayRuntime.getMappingInfo(root);
                            mappingConsistent = !!(info
                                && info.tokenHash === ownership.active
                                && info.face === face
                                && info.baseUrl === targetBaseUrl
                                && info.loginCredential === current.loginCredential
                                && info.authGeneration === (current.authGeneration || ''));
                        } else if (typeof relayRuntime.getMappingFingerprint === 'function') {
                            const mapped = relayRuntime.getMappingFingerprint(root);
                            mappingConsistent = mapped !== null && mapped === ownership.active;
                        }
                        let consistent = false;
                        if (inspectRelayActive) {
                            const checked = await inspectRelayActive(directories, ownership.active);
                            consistent = !!(checked && checked.ok === true && checked.consistent === true);
                        }
                        if (mappingConsistent && consistent) {
                            const finalSettings = await readSettingsCompat(directories);
                            if (!relayPreconditionsOk(finalSettings)
                                || finalSettings.customUrl !== targetBaseUrl
                                || finalSettings.customModel !== settings.customModel) {
                                throw relayPreconditionFailed();
                            }
                            if (epochFor(root) !== startEpoch || isLogoutInFlight(root)) {
                                skipFinalRevoke = true;
                                throw bindingConflict();
                            }
                            sendJson(res, 200, { status: 'synced', face, base_url: targetBaseUrl });
                            return;
                        }
                    }
                    if (pendingTransition || noAttemptPendingConfirm) {
                        // 过渡态下 active 不一致时不轮换（轮换会覆盖 pending）；
                        // 非破坏性拒绝须保留 active 凭据/映射/pending（除非
                        // catch 中检测到设置漂移并实际清理）。
                        preserveActiveMapping = true;
                        throw relayPreconditionFailed();
                    }
                    // 非幂等轮换：写新凭据前先撤销旧内存映射并中止在途请求，
                    // 避免旧 relay credential 在写窗口内继续可用。
                    revokeRelayRoot(root);
                    const rawCredential = crypto.randomBytes(32).toString('base64url');
                    let written;
                    try {
                        written = await writeRelayCredential(directories, {
                            rawCredential,
                            face,
                            targetBaseUrl,
                            expectedLoginCredential: current.loginCredential,
                            requirePending: pending !== null,
                            attemptId: syncBody.attemptId === null
                                ? crypto.randomBytes(16).toString('base64url')
                                : syncBody.attemptId,
                        });
                    } catch {
                        written = { ok: false, reason: 'store_failed', partial: true };
                    }
                    if (!written || written.ok !== true) {
                        revokeRelayRoot(root);
                        if (written && written.reason === 'conflict') throw bindingConflict();
                        if (written && written.reason === 'not_connected') throw bindingConflict();
                        if (written && (written.reason === 'nonplugin_entry'
                            || written.reason === 'nonplugin_or_residual_entry')) {
                            // 运行时发现非插件/残留 Custom 条目（后者可能已提交新
                            // relay credential）：与 /status 复核一致，立即清插件
                            // 自有条目与归属（保留用户条目、清精确插件 relay URL），
                            // 清不干净按 partial fail-closed。残留分支必须重读记录，
                            // 才能拿到刚提交的 pending.new_fingerprint 一并清理。
                            failureCleanupAttempted = true;
                            let cleanupRecord = current;
                            if (written.reason === 'nonplugin_or_residual_entry') {
                                let detailed = null;
                                try {
                                    detailed = await readBindingRecordDetailed(directories);
                                } catch {
                                    detailed = { readFailed: true, record: null };
                                }
                                if (!detailed || detailed.readFailed) throw relaySyncPartial();
                                cleanupRecord = detailed.record || current;
                            }
                            let cleaned = null;
                            if (typeof cleanupPluginArtifacts === 'function') {
                                try {
                                    cleaned = await cleanupPluginArtifacts(directories, cleanupRecord, {
                                        clearUrl: true,
                                        clearOwnership: true,
                                    });
                                } catch { cleaned = null; }
                            }
                            if (!cleaned || cleaned.ok !== true) throw relaySyncPartial();
                            throw relayPreconditionFailed();
                        }
                        if (written && written.reason === 'no_pending'
                            || written && written.reason === 'invalid_face'
                            || written && written.reason === 'ownership_mismatch'
                            || written && written.reason === 'invalid_credential') {
                            throw relayPreconditionFailed();
                        }
                        if (written && written.partial === false) throw customSourceWriteFailed();
                        throw relaySyncPartial();
                    }
                    // 写凭据/清理条目均可能等待较久：激活映射与返回成功前再次
                    // 复核 settings 前置与 URL/model，期间被改到第三方或失效则失败。
                    // 凭据已落盘：失败时必须先按归属清掉刚提交的 relay credential
                    // 与 relay_ownership（不改 URL），否则 settings 已指向第三方时
                    // ST 会把该 relay credential 发给第三方；清不掉按 partial 返回。
                    const discardCommitted = async () => {
                        failureCleanupAttempted = true;
                        if (!cleanupPluginArtifacts || !written.record) return false;
                        try {
                            const cleaned = await cleanupPluginArtifacts(directories, written.record, {
                                clearUrl: false,
                                clearOwnership: true,
                            });
                            return !!(cleaned && cleaned.ok === true);
                        } catch {
                            return false;
                        }
                    };
                    const postWriteSettings = await readSettingsCompat(directories);
                    if (!relayPreconditionsOk(postWriteSettings)
                        || postWriteSettings.customUrl !== targetBaseUrl
                        || postWriteSettings.customModel !== settings.customModel) {
                        if (!(await discardCommitted())) throw relaySyncPartial();
                        throw relayPreconditionFailed();
                    }
                    if (epochFor(root) !== startEpoch || isLogoutInFlight(root)) {
                        revokeRelayRoot(root);
                        if (!(await discardCommitted())) throw relaySyncPartial();
                        throw bindingConflict();
                    }
                    let activated = false;
                    try {
                        activated = relayRuntime.activate({
                            directories,
                            rawCredential,
                            face,
                            baseUrl: targetBaseUrl,
                            loginCredential: current.loginCredential,
                            authGeneration: current.authGeneration,
                        });
                    } catch {
                        activated = false;
                    }
                    if (!activated) {
                        revokeRelayRoot(root);
                        if (!(await discardCommitted())) throw relaySyncPartial();
                        throw relayUnavailable();
                    }
                    if (syncBody.attemptId === null) {
                        relayAttemptByRoot.set(root, SUPERSEDED_ATTEMPT);
                        relayAttemptSeqByRoot.delete(root);
                    } else {
                        relayAttemptByRoot.set(root, syncBody.attemptId);
                    }
                    sendJson(res, 200, { status: 'synced', face, base_url: targetBaseUrl });
                } catch (error) {
                    let latest = null;
                    let latestRead = false;
                    const readLatest = async () => {
                        if (latestRead) return latest;
                        latestRead = true;
                        try { latest = await readSettingsCompat(directories); } catch { latest = null; }
                        return latest;
                    };
                    // 409 not_connected（logout/重绑/epoch 变化/无绑定）同样意味着
                    // 当前绑定已变，UI 不得用旧快照回滚；错误体统一带 binding_changed。
                    if (error instanceof GatewayError && error.status === 409
                        && error.code === 'not_connected') {
                        error.extra = { ...(error.extra || {}), binding_changed: true };
                    }
                    // 持久化 settings 在请求期间偏离目标（例如另一标签页改成第三方
                    // URL / 换模型 / 启用注入）时，插件 relay credential 若仍在
                    // api_key_custom 就可能被 ST 发往新地址。先按归属清除插件条目
                    // 与归属（不改 URL），并在错误体带 settings_changed:true，让 UI
                    // 不要用旧内存快照覆盖磁盘上更新的配置。
                    if (targetBaseUrlForFailure !== null
                        && typeof cleanupPluginArtifacts === 'function') {
                        const currentSettings = await readLatest();
                        const latestReadable = !!(currentSettings && currentSettings.readable === true);
                        const allowedFailureUrls = [targetBaseUrlForFailure];
                        if (pendingTransitionForFailure && pendingTargetBaseUrlForFailure) {
                            allowedFailureUrls.push(pendingTargetBaseUrlForFailure);
                        }
                        const currentUrl = latestReadable && typeof currentSettings.customUrl === 'string'
                            ? currentSettings.customUrl
                            : null;
                        const urlUnsafe = !latestReadable
                            || currentUrl === null
                            || !allowedFailureUrls.includes(currentUrl);
                        transitioningToPending = !!(pendingTransitionForFailure
                            && latestReadable && pendingTargetBaseUrlForFailure
                            && currentUrl === pendingTargetBaseUrlForFailure);
                        const changedAfterBaseline = !!(baselineSettings && currentSettings
                            && baselineSettings.readable === true && latestReadable
                            && !transitioningToPending
                            && (currentSettings.customModel !== baselineSettings.customModel
                                || !relayPreconditionsOk(currentSettings)));
                        if (urlUnsafe || changedAfterBaseline) {
                            if (!failureCleanupAttempted) {
                                failureCleanupAttempted = true;
                                let detailed = null;
                                try {
                                    detailed = await readBindingRecordDetailed(directories);
                                } catch {
                                    detailed = { readFailed: true, record: null };
                                }
                                if (!detailed || detailed.readFailed) {
                                    throw relaySyncPartial({ settings_changed: true });
                                }
                                const record = detailed.record;
                                const ownership = record && record.relayOwnership;
                                const hasCredential = !!(ownership
                                    && (ownership.active
                                        || (ownership.pending && ownership.pending.newFingerprint)));
                                if (hasCredential) {
                                    let cleaned = null;
                                    try {
                                        cleaned = await cleanupPluginArtifacts(directories, record, {
                                            clearUrl: false,
                                            clearOwnership: true,
                                        });
                                    } catch { cleaned = null; }
                                    if (!cleaned || cleaned.ok !== true) {
                                        throw relaySyncPartial({ settings_changed: true });
                                    }
                                }
                            }
                            if (error instanceof GatewayError) {
                                error.extra = { ...(error.extra || {}), settings_changed: true };
                            }
                        }
                    }
                    // 非破坏性过渡/延迟分支：未触发设置漂移清理时保留 active
                    // 内存映射，不得在最终 catch 中误撤销。但请求期间 URL 已从
                    // active 漂到 pending target 时不能再保留旧映射：须撤销以中止
                    // 在途请求，防止 URL 切回 active 后旧凭据无需复核即恢复可用。
                    if (preserveActiveMapping && !failureCleanupAttempted
                        && !transitioningToPending) {
                        skipFinalRevoke = true;
                    }
                    // 给需要 UI 同步内存设置的错误附上当前可读的 custom_url/model
                    // （不含凭据）；UI 据此对齐内存，避免后续 settings 保存覆盖磁盘新值。
                    if (error instanceof GatewayError && error.extra
                        && (error.extra.settings_changed === true
                            || error.extra.binding_changed === true)) {
                        const currentSettings = await readLatest();
                        const snapshot = clientSettingsSnapshot(currentSettings);
                        if (snapshot) Object.assign(error.extra, snapshot);
                    }
                    throw error;
                }
            });
        } catch (error) {
            // 契约：/relay-sync 任一步失败都撤销旧映射（包括模型校验/目录查询等
            // 轮换前失败），旧 relay credential 不得继续可用。例外：绑定在写入前
            // 已变化（epoch/logout）时，新绑定可能已由 writeBinding 恢复映射，
            // 本请求没有写入任何凭据，不能再撤销别人的新映射。
            if (started && root !== null && !skipFinalRevoke) revokeRelayRoot(root);
            sendError(res, error);
        }
    }

    // B2 防截断分节规划：固定转发数据面 /v1/chat/completions；请求体、上游响应体、
    // 绑定 key 一律不落日志。未连接时 readBinding 恒空 → 恒 409 not_connected（预期 fail-closed）。
    // 数据面 401 的 key 刷新见 callDataPlane。
    async function planHandler(req, res) {
        try {
            assertAllowedHost(req, allowedHosts);
            const directories = planRequireDirectories(req);
            assertSameOrigin(req);
            // 限频先于读 body / 上游调用（评审 E）：每用户固定窗口。
            takePlanToken(directories.root);
            // 身份先于请求体：未连接时 /plan 恒 409，不解析/不回显请求体。
            try { await reconcileRelayMapping(directories); } catch { /* best effort */ }
            const binding = await resolveBindingRecordFor(directories);
            const planEpoch = epochFor(directories.root);
            // /plan 请求体专用上限 64KiB（提示词 ≤32768 字符且转义后 ≤60KiB）。
            const rawBody = await readPlanBody(req, PLAN_MAX_BYTES);
            const { model, prompt } = validatePlanBody(rawBody);
            const payload = {
                model,
                messages: [{ role: 'user', content: prompt }],
                temperature: PLAN_TEMPERATURE,
                max_tokens: PLAN_MAX_TOKENS,
            };
            const planOptions = {
                fetchImpl,
                maxBytes,
            };
            const upstream = await callDataPlane(directories, binding, planEpoch, (key) => postPlan(
                `${DATA_ORIGIN}${PLAN_CHAT_COMPLETIONS_PATH}`,
                key,
                payload,
                planOptions,
            ));
            sendJson(res, 200, { text: extractPlanText(upstream) });
        } catch (error) {
            sendError(res, error);
        }
    }

    // 数据面调用的统一入口（/plan、/memory/chat、/memory/count 共用）：send(key)
    // 负责真正调用上游，数据面 401 时抛 binding_invalidated。
    //
    // key 重置自动刷新：数据面 401（invalid_key / key 重置）且记录带 login_credential
    // 时，经查询面 GET /api/plugin/me/key 取当前 key，信封刷新成功后再重发
    // 一次上游。查询面 401（P3 起）属登录失效，与数据面 key 401 区分：前者刷新
    // 也不会成功，最终按固定 409 返回，不把两类混成一个用户提示。
    async function callDataPlane(directories, binding, dataEpoch, send) {
        try {
            return await send(binding.key);
        } catch (error) {
            const keyInvalidated = error instanceof GatewayError && error.code === 'binding_invalidated';
            if (!keyInvalidated
                || !refreshKey
                || typeof binding.loginCredential !== 'string'
                || binding.loginCredential.length === 0) {
                throw error;
            }
            let refreshed;
            try {
                refreshed = await gatewayClient.fetchMeKey(binding.loginCredential);
            } catch (refreshError) {
                // 查询面 401 = 登录凭据失效，刷新 key 不会成功：清本地登录并
                // 返回 409 引导重新连接（与数据面 key 401 的刷新路径区分）。
                if (refreshError && refreshError.unauthorized === true) {
                    // 处置必须与查询面一致：有在途连接时延迟清算，由连接收尾
                    // 或下一次调用补判（当场清会作废另一标签紧接着落地的
                    // approved）。
                    //
                    // connectStarting 期间也要登记：那条 401 可能是重新授权
                    // 撤旧凭据的预期结果，不能丢——连接落点不再拒装会话，
                    // 记录会留在原处由收尾补判（成功换绑时 writeApprovedFor
                    // 自己删掉它，失败收尾时 settle 兑现它）。
                    const root = directories.root;
                    if (epochFor(root) !== dataEpoch) throw bindingConflict();
                    // 复核与清理放在同一把锁里：在途连接可能恰好在这一刻开始
                    // （/connect 先占 connectStarting 再发上游），锁外判完再进
                    // invalidateLogin 会把它撞掉。锁内重判 connectStarting/
                    // connectSession 后，再决定登记延迟失效还是当场清。
                    const outcome = await withRootLock(root, async () => {
                        if (epochFor(root) !== dataEpoch) return 'conflict';
                        if (isLogoutInFlight(root)) return 'conflict';
                        if (connectSessionFor(root) !== null || connectStarting.has(root)) {
                            deferredInvalidation.set(root, binding.loginCredential);
                            return 'conflict';
                        }
                        // 已在锁内，直接调用无锁体（withRootLock 不可重入）。
                        return invalidateLoginLocked(directories, binding.loginCredential, dataEpoch);
                    });
                    if (outcome === 'conflict') throw bindingConflict();
                    if (outcome === 'read_failed'
                        && epochFor(root) === dataEpoch
                        && !deferredInvalidation.has(root)) {
                        // 复读暂时失败：既没清也没记，这条失效会凭空消失，
                        // 读盘恢复后 /status 又会把已废凭据报成 authorized。
                        // 登记给下一次收尾重判。期间重绑过就作废（这条 401
                        // 属于旧绑定），且不得覆盖当前凭据的有效记录。
                        deferredInvalidation.set(root, binding.loginCredential);
                    }
                    throw loginInvalid();
                }
                throw error;
            }
            // S3/F3：查询面取新 key 期间 logout / 登录失效 / 新 approved 可能
            // 发生；世代变了就不写信封（绝不让慢请求把已退出的登录或上一
            // 账号的 key 重新激活）。
            if (epochFor(directories.root) !== dataEpoch) throw bindingConflict();
            let refreshOutcome = { envelope: false, custom: false, conflict: false };
            try {
                refreshOutcome = await refreshBindingLocked(
                    directories,
                    refreshed.key,
                    refreshed.username,
                    { expectedLoginCredential: binding.loginCredential },
                    dataEpoch,
                );
            } catch {
                refreshOutcome = { envelope: false, custom: false, conflict: false };
            }
            if (refreshOutcome.conflict) throw bindingConflict();
            if (!refreshOutcome.envelope) throw error;
            // Custom 同步失败只是 best-effort：信封已刷新，重发仍用新 key。
            // 新 key 双写成功：只重发一次；仍失败 → 固定 502（不循环刷新）。
            return await send(refreshed.key);
        }
    }

    // 记忆后台请求的公共前置，顺序与 /plan 相同：Host、身份、同源、限流（先于读
    // body 与上游调用）、relay 映射协调、绑定、epoch，最后才读并校验请求体。
    // 未连接时不解析请求体。
    async function memoryAdmission(req, takeToken, validateBody, invalidFactory) {
        assertAllowedHost(req, allowedHosts);
        const directories = planRequireDirectories(req);
        assertSameOrigin(req);
        takeToken(directories.root);
        try { await reconcileRelayMapping(directories); } catch { /* best effort; relay rechecks */ }
        const binding = await resolveBindingRecordFor(directories);
        const epoch = epochFor(directories.root);
        const rawBody = await readPlanBody(req, MEMORY_MAX_BYTES, invalidFactory);
        return { directories, binding, epoch, body: validateBody(rawBody) };
    }

    // 预检计数：把校验后重建的完整请求视图（含 tools / tool_choice / response_format）
    // 原样交给网关数，只带回输入 token 数与计数来源，不发送模型请求。上游侧的失败
    // 不是路由错误而是「拿不到数」，一律 200 + {status:'unavailable'}；只有路由自身的
    // 前置错误才走 HTTP 错误码。
    async function memoryCountHandler(req, res) {
        try {
            const { directories, binding, epoch, body } = await memoryAdmission(
                req,
                takeMemoryCountToken,
                validateMemoryCountBody,
                invalidMemoryCountRequest,
            );
            const url = `${DATA_ORIGIN}${MEMORY_COUNT_PATH}`;
            const countOptions = { fetchImpl, maxBytes };
            let result;
            try {
                const outcome = await callDataPlane(directories, binding, epoch, (key) => postCountOnce(url, key, body, countOptions));
                result = Object.hasOwn(outcome, 'payload')
                    ? normalizeCountResult(outcome.payload, body.model)
                    : countUnavailable(body.model, countReasonForStatus(outcome.status));
            } catch (error) {
                const soft = error instanceof GatewayError && Object.hasOwn(COUNT_SOFT_REASONS, error.code);
                if (!soft) throw error;
                result = countUnavailable(body.model, COUNT_SOFT_REASONS[error.code]);
            }
            sendJson(res, 200, result);
        } catch (error) {
            sendError(res, error);
        }
    }

    // 记忆后台模型请求：固定转发数据面 /v1/chat/completions，采样参数由服务端写死；
    // state/summary 的 max_tokens 为 2048，profile 为 16384；response_format 只在
    // task:'summary' 时转发。请求体、上游响应体、绑定 key 一律不落日志。
    async function memoryChatHandler(req, res) {
        try {
            const { directories, binding, epoch, body } = await memoryAdmission(
                req,
                takeMemoryChatToken,
                validateMemoryChatBody,
                invalidMemoryChatRequest,
            );
            const payload = {
                model: body.model,
                messages: body.messages,
                temperature: MEMORY_TEMPERATURE,
                max_tokens: body.task === 'profile' ? MEMORY_PROFILE_MAX_TOKENS : MEMORY_MAX_TOKENS,
                ...(body.response_format !== undefined ? { response_format: body.response_format } : {}),
            };
            const chatOptions = { fetchImpl, maxBytes };
            const upstream = await callDataPlane(directories, binding, epoch, (key) => postPlan(
                `${DATA_ORIGIN}${PLAN_CHAT_COMPLETIONS_PATH}`,
                key,
                payload,
                chatOptions,
            ));
            sendJson(res, 200, { text: extractPlanText(upstream) });
        } catch (error) {
            sendError(res, error);
        }
    }

    function metadataStoreErrorToGateway(error) {
        const code = error && error.code;
        if (code === 'forbidden') return forbidden();
        if (code === 'chat_not_found') return chatNotFound();
        if (code === 'metadata_conflict') return metadataConflict();
        if (code === 'metadata_write_failed') return metadataWriteFailed();
        return metadataWriteFailed();
    }

    // POST /memory/metadata：记忆 metadata 唯一持久化入口（plugin-3.7）。
    // 鉴权顺序：Host → ST 用户目录 → 专用目录前置校验（root / chats / groupChats）
    // → 严格同源 → 独立 60 次/分/root 限流 → 4 MiB 请求体 → 严格字段校验 →
    // root 锁内整段读写。不要求网关绑定。
    async function memoryMetadataHandler(req, res) {
        try {
            assertAllowedHost(req, allowedHosts);
            const directories = planRequireDirectories(req);
            try {
                await validateMetadataDirectories(directories);
            } catch (error) {
                if (error instanceof GatewayError) throw error;
                throw forbidden();
            }
            assertSameOrigin(req);
            const root = directories.root;
            takeMemoryMetadataToken(root);
            const rawBody = await readPlanBody(
                req,
                MEMORY_METADATA_MAX_BYTES,
                invalidMemoryMetadataRequest,
            );
            const request = validateMemoryMetadataBody(rawBody);
            let outcome;
            try {
                outcome = await withRootLock(root, () => chatMetadataStore.writeMetadata(directories, request));
            } catch (error) {
                if (error instanceof GatewayError) throw error;
                throw metadataStoreErrorToGateway(error);
            }
            if (!outcome || outcome.ok !== true
                || typeof outcome.integrity !== 'string' || outcome.integrity.length === 0) {
                throw metadataWriteFailed();
            }
            sendJson(res, 200, { ok: true, integrity: outcome.integrity });
        } catch (error) {
            sendError(res, error);
        }
    }

    // 写/刷新适配器返回值归一化：生产适配器返回结构化对象，测试/旧适配器可能
    // 仍返回 boolean。未知形态一律按失败（fail-closed）。
    function normalizeCustomWriteResult(value) {
        if (value === true) {
            return {
                ok: true,
                conflict: false,
                known: true,
                customWritten: true,
                envelopeWritten: true,
            };
        }
        if (isPlainObject(value)) {
            const customKnown = typeof value.customWritten === 'boolean';
            const envelopeKnown = typeof value.envelopeWritten === 'boolean';
            return {
                ok: value.ok === true || value.written === true,
                conflict: value.conflict === true,
                known: customKnown && envelopeKnown,
                customWritten: customKnown ? value.customWritten : null,
                envelopeWritten: envelopeKnown ? value.envelopeWritten : null,
            };
        }
        // boolean false / null / 未知形态：旧适配器无法报告写入进度，按“未知”
        // 处理（core 映射 partial，不谎称完全未写）。
        return {
            ok: false,
            conflict: false,
            known: false,
            customWritten: null,
            envelopeWritten: null,
        };
    }

    function normalizeRefreshResult(value) {
        if (value === true) return { envelope: true, custom: true, conflict: false };
        if (isPlainObject(value)) {
            return {
                envelope: value.envelope === true || value.ok === true,
                custom: value.custom === true,
                conflict: value.conflict === true,
            };
        }
        return { envelope: false, custom: false, conflict: false };
    }

    const handlers = {
        status: statusHandler,
        keys: keysHandler,
        models: modelsHandler,
        balance: balanceHandler,
        accountSummary: accountSummaryHandler,
        modelHealth: modelHealthHandler,
        login: loginHandler,
        plan: planHandler,
        memoryCount: memoryCountHandler,
        memoryChat: memoryChatHandler,
        memoryMetadata: memoryMetadataHandler,
        applyModel: applyModelHandler,
        relaySync: relaySyncHandler,
        connect: connectHandler,
        connectStatus: connectStatusHandler,
        logout: logoutHandler,
        releaseCustomKey: releaseCustomKeyHandler,
    };

    function registerRoutes(router) {
        if (!router || typeof router.get !== 'function' || typeof router.post !== 'function') {
            throw new TypeError('registerRoutes requires an Express-style router');
        }
        const gate = (handler) => {
            if (!startupReady) return handler;
            return async (req, res, ...rest) => {
                const root = req && req.user && req.user.directories
                    ? req.user.directories.root
                    : null;
                let ready = startupReady;
                if (startupRoots && typeof root === 'string') {
                    const entry = startupRoots.get(root);
                    if (entry) {
                        ready = entry && typeof entry.then === 'function'
                            ? entry
                            : (entry.promise && typeof entry.promise.then === 'function'
                                ? entry.promise
                                : startupReady);
                    }
                }
                try {
                    await ready;
                } catch {
                    // 启动核对内部已捕获异常；即使 promise 意外拒绝也继续交给
                    // 处理器按未轮换状态 fail-closed 处理（中继无内存映射）。
                }
                return handler(req, res, ...rest);
            };
        };
        router.get('/status', gate(handlers.status));
        router.get('/keys', gate(handlers.keys));
        router.get('/models', gate(handlers.models));
        router.get('/balance', gate(handlers.balance));
        router.get('/account-summary', gate(handlers.accountSummary));
        router.get('/model-health', gate(handlers.modelHealth));
        router.post('/login', gate(handlers.login));
        router.post('/plan', gate(handlers.plan));
        router.post('/memory/count', gate(handlers.memoryCount));
        router.post('/memory/chat', gate(handlers.memoryChat));
        router.post('/memory/metadata', gate(handlers.memoryMetadata));
        router.post('/apply-model', gate(handlers.applyModel));
        router.post('/relay-sync', gate(handlers.relaySync));
        router.post('/connect', gate(handlers.connect));
        router.get('/connect/status', gate(handlers.connectStatus));
        router.post('/logout', gate(handlers.logout));
        router.post('/release-custom-key', gate(handlers.releaseCustomKey));
    }

    return {
        handlers,
        registerRoutes,
        handleRelayKeyRefresh,
        handleRelayLoginUnauthorized,
    };
}

module.exports = {
    createCore,
    PORTAL_ORIGIN,
    DATA_ORIGIN,
    BINDING_SECRET_KEY,
    MESSAGE_STATUS,
};
