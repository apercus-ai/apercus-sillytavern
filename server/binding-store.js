'use strict';

// 网关连接记录（SillyTavern 密钥库 apercus_gateway 命名空间）的序列化与解析。
// 纯函数、零依赖、无副作用：写入方（secrets-binding 适配器）与测试共用同一形态。
//
// v3 记录形态（网关连接契约 v1.35 §connect-0.2：approved 恰一次交付
// login_credential ＋ key ＋ username）：{"version":1,"login_credential":...,
// "key":...,"username":...}。整体序列化为字符串写入 SecretValue.value
// （ST secrets 为数组 schema，value 只收字符串）；禁止直写扁平 JSON。
// 解析 fail-closed：密钥库里的手改坏数据/版本漂移一律返回 null，绝不变成可用绑定。

const BINDING_NAMESPACE = 'apercus_gateway';
// ST Custom OpenAI-compatible 源生成鉴权读取的命名空间（chat-completions.js
// readSecret(directories, SECRET_KEYS.CUSTOM)）——"用户只填 URL、key 由连接交付"
// 口径的落位。
const CUSTOM_SOURCE_NAMESPACE = 'api_key_custom';

const { isRelayFace, isKnownRelayBaseUrl, RELAY_FACES } = require('./relay-config');

const MAX_RELAY_HISTORY = 8;
const MAX_RELEASED_ATTEMPTS = 32;
const RELAY_FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const BINDING_FIELDS = new Set([
    'version', 'login_credential', 'key', 'username',
    'custom_keys', 'auth_generation', 'attempt_id', 'released_attempts', 'relay_ownership',
]);
const OWNERSHIP_FIELDS = new Set(['base_url', 'face', 'active', 'pending', 'history']);
const OWNERSHIP_PENDING_FIELDS = new Set(['target_base_url', 'face', 'new_fingerprint']);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(obj, allowed) {
    for (const key of Object.keys(obj)) {
        if (!allowed.has(key)) return false;
    }
    return true;
}

function isFingerprint(value) {
    return typeof value === 'string' && RELAY_FINGERPRINT_RE.test(value);
}

// relay_ownership 严格解析：未知键/非法 URL/非法 face/重复或非法指纹一律判坏。
// 返回冻结的 camelCase 对象或 null；undefined 表示未配置（返回 undefined）。
function parseRelayOwnership(value) {
    if (value === undefined) return undefined;
    if (!isPlainObject(value) || !hasOnlyKeys(value, OWNERSHIP_FIELDS)) return null;
    const hasActive = value.active !== undefined && value.active !== null;
    const hasBase = value.base_url !== undefined || value.face !== undefined;
    if (!hasActive && value.pending === undefined) return null;
    if (hasActive !== hasBase) return null;
    if (hasActive) {
        if (!isKnownRelayBaseUrl(value.base_url) || !isRelayFace(value.face)) return null;
        if (value.base_url !== require('./relay-config').baseUrlForFace(value.face)) return null;
        if (!isFingerprint(value.active)) return null;
    }
    let pending = null;
    if (value.pending !== undefined) {
        if (!isPlainObject(value.pending) || !hasOnlyKeys(value.pending, OWNERSHIP_PENDING_FIELDS)) {
            return null;
        }
        if (!isKnownRelayBaseUrl(value.pending.target_base_url)
            || !isRelayFace(value.pending.face)) return null;
        if (value.pending.target_base_url !== require('./relay-config').baseUrlForFace(value.pending.face)) {
            return null;
        }
        if (value.pending.new_fingerprint !== undefined
            && !isFingerprint(value.pending.new_fingerprint)) return null;
        pending = {
            targetBaseUrl: value.pending.target_base_url,
            face: value.pending.face,
            newFingerprint: value.pending.new_fingerprint === undefined
                ? null
                : value.pending.new_fingerprint,
        };
    }
    let history = [];
    if (value.history !== undefined) {
        if (!Array.isArray(value.history) || value.history.length > MAX_RELAY_HISTORY) return null;
        const seen = new Set();
        for (const item of value.history) {
            if (!isFingerprint(item) || seen.has(item)) return null;
            seen.add(item);
            history.push(item);
        }
    }
    return Object.freeze({
        baseUrl: hasActive ? value.base_url : null,
        face: hasActive ? value.face : null,
        active: hasActive ? value.active : null,
        pending: pending === null ? null : Object.freeze(pending),
        history: Object.freeze(history),
    });
}

function serializeRelayOwnership(value) {
    if (value === undefined || value === null) return undefined;
    if (!isPlainObject(value)) return null;
    // 接受解析后的 camelCase 内部形态或信封 snake_case 形态。
    const normalized = parseRelayOwnership({
        base_url: value.base_url !== undefined ? value.base_url : (value.baseUrl === null ? undefined : value.baseUrl),
        face: value.face === null ? undefined : value.face,
        active: value.active === null ? undefined : value.active,
        pending: value.pending === null || value.pending === undefined
            ? undefined
            : {
                target_base_url: value.pending.target_base_url !== undefined
                    ? value.pending.target_base_url
                    : value.pending.targetBaseUrl,
                face: value.pending.face,
                new_fingerprint: value.pending.new_fingerprint !== undefined
                    ? value.pending.new_fingerprint
                    : (value.pending.newFingerprint === null ? undefined : value.pending.newFingerprint),
            },
        history: value.history,
    });
    if (normalized === null) return null;
    const out = {};
    if (normalized.active !== null) {
        out.base_url = normalized.baseUrl;
        out.face = normalized.face;
        out.active = normalized.active;
    }
    if (normalized.pending !== null) {
        out.pending = {
            target_base_url: normalized.pending.targetBaseUrl,
            face: normalized.pending.face,
        };
        if (normalized.pending.newFingerprint !== null) {
            out.pending.new_fingerprint = normalized.pending.newFingerprint;
        }
    }
    if (normalized.history.length > 0) out.history = normalized.history.slice();
    return out;
}

// 绑定 key 的写/读双侧统一校验：非空 string、≤4096、无控制字符（CRLF 等会进
// Authorization 被拒，也会破坏 JSON 信封外的使用面）。
function isValidBindingKey(key) {
    return typeof key === 'string' && key.length > 0 && key.length <= 4096
        && !/[\r\n\x00-\x1f\x7f]/.test(key);
}

// 插件登录凭据同口径：非空 string、≤4096、无控制字符（它要进 Bearer 头）。
function isValidLoginCredential(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 4096
        && !/[\r\n\x00-\x1f\x7f]/.test(value);
}

function isValidUsername(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 512
        && !/[\r\n\x00-\x1f\x7f]/.test(value);
}

// custom_keys 是插件写入过 api_key_custom 的历史 key 列表（≤8），用于注销/
// 失效清理时按值识别插件自有条目（含 ST 里已 inactive 的旧条目）。旧信封没有
// 该字段 → []。序列化侧去重（同一 key 重复写不累积）；解析侧更严格：重复项
// 直接判坏（fail-closed，绝不把坏列表当归属依据）。
const MAX_CUSTOM_KEYS = 8;

// 账号代际：标识「这条绑定是哪一次重绑写下的」，只做等值比较、不承载语义。
// 用随机串而非计数器——多标签/多进程并发写计数器会撞，随机串不会。
// 老记录缺该字段是合法的（惰性回填补上），所以解析侧给空串而非拒绝。
const MAX_AUTH_GENERATION = 64;

function isValidAuthGeneration(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_AUTH_GENERATION
        && !/[\r\n\x00-\x1f\x7f]/.test(value);
}

// 128 位熵的十六进制串。每次重绑生成一个新值；非重绑写入必须原样透传旧值。
function newAuthGeneration() {
    return require('node:crypto').randomBytes(16).toString('hex');
}

// 当前接入令牌：只存最近一次 /apply-model 登记/签发的 attempt_id，供服务重启后
// /release-custom-key 核对「清理请求仍属当前接入」，不再只凭 auth_generation。
// 与 API 的 attempt_id 同形（[A-Za-z0-9_-]{1,128}），老信封缺失合法（空串）。
const MAX_ATTEMPT_ID = 128;

function isValidAttemptId(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_ATTEMPT_ID
        && /^[A-Za-z0-9_-]+$/.test(value);
}

function normalizeReleasedAttemptsForSerialize(value, currentAttemptId) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) return null;
    const list = [];
    for (const item of value) {
        if (!isValidAttemptId(item)) return null;
        if (!list.includes(item)) list.push(item);
    }
    if (list.length <= MAX_RELEASED_ATTEMPTS) return list;
    // 当前 attempt_id 若已被释放，其墓碑不能被后续新墓碑挤出：否则重启后
    // currentAttemptReleased() 会误判为未释放并重新激活/轮换已取消的接入。
    if (typeof currentAttemptId === 'string' && currentAttemptId.length > 0
        && list.includes(currentAttemptId)) {
        const others = list.filter((item) => item !== currentAttemptId);
        const kept = others.slice(others.length - (MAX_RELEASED_ATTEMPTS - 1));
        return [currentAttemptId].concat(kept);
    }
    return list.slice(list.length - MAX_RELEASED_ATTEMPTS);
}

function parseReleasedAttempts(value) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_RELEASED_ATTEMPTS) return null;
    const list = [];
    const seen = new Set();
    for (const item of value) {
        if (!isValidAttemptId(item) || seen.has(item)) return null;
        seen.add(item);
        list.push(item);
    }
    return list;
}

function normalizeCustomKeysForSerialize(value) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > MAX_CUSTOM_KEYS) return null;
    const keys = [];
    for (const item of value) {
        if (!isValidBindingKey(item)) return null;
        if (!keys.includes(item)) keys.push(item);
    }
    return keys;
}

function parseCustomKeys(value) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_CUSTOM_KEYS) return null;
    const keys = [];
    const seen = new Set();
    for (const item of value) {
        if (!isValidBindingKey(item)) return null;
        if (seen.has(item)) return null;
        seen.add(item);
        keys.push(item);
    }
    return keys;
}

// 放宽校验入口（core 归一化测试 stub 记录用）：非法 → null；合法 → 去重数组。
function normalizeCustomKeys(value) {
    return normalizeCustomKeysForSerialize(value);
}

// 三字段均合法；可选 custom_keys 严格校验（string[]、去重、≤8、逐项合法）、
// 可选 relay_ownership 严格校验（只存指纹）。输出键序固定
// version/login_credential/key/username/custom_keys/auth_generation/attempt_id/relay_ownership
// （空列表、空代际、空 attempt_id 与未配置 ownership 省略对应字段）。任何非法入参返回 null。
function serializeBindingRecord(record) {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
        return null;
    }
    const loginCredential = record.loginCredential;
    const key = record.key;
    const username = record.username;
    if (!isValidLoginCredential(loginCredential)) return null;
    if (!isValidBindingKey(key)) return null;
    if (!isValidUsername(username)) return null;
    const customKeys = normalizeCustomKeysForSerialize(record.customKeys);
    if (customKeys === null) return null;
    const authGeneration = record.authGeneration;
    // 空串与缺失同义＝「这条记录还没有代际」（老信封升级中）。非空则必须合法；
    // 拒绝它是为了不让手改坏的代际冒充「无代际」而静默降级。
    const hasGeneration = authGeneration !== undefined && authGeneration !== null && authGeneration !== '';
    if (hasGeneration && !isValidAuthGeneration(authGeneration)) {
        return null;
    }
    const attemptId = record.attemptId;
    const hasAttemptId = attemptId !== undefined && attemptId !== null && attemptId !== '';
    if (hasAttemptId && !isValidAttemptId(attemptId)) {
        return null;
    }
    const releasedAttempts = normalizeReleasedAttemptsForSerialize(
        record.releasedAttempts, hasAttemptId ? attemptId : '',
    );
    if (releasedAttempts === null) return null;
    const relayOwnership = serializeRelayOwnership(record.relayOwnership);
    if (relayOwnership === null) return null;
    const payload = {
        version: 1,
        login_credential: loginCredential,
        key,
        username,
    };
    if (customKeys.length > 0) payload.custom_keys = customKeys;
    if (hasGeneration) payload.auth_generation = authGeneration;
    if (hasAttemptId) payload.attempt_id = attemptId;
    if (releasedAttempts.length > 0) payload.released_attempts = releasedAttempts;
    if (relayOwnership !== undefined) payload.relay_ownership = relayOwnership;
    return JSON.stringify(payload);
}

// string → JSON.parse → plain object → version === 1（严格）→ 三字段合法
// → 返回冻结 { loginCredential, key, username, customKeys, authGeneration, attemptId }；
// 任何一步失败返回 null（fail-closed）。
//
// auth_generation 缺失 → 空串（老记录，合法）。存在但形状非法 → 整条判坏：
// 一个被手改坏的代际不该被当成「无代际」，否则它会静默走老记录路径。
function parseBindingRecord(value) {
    if (typeof value !== 'string' || value.length === 0) {
        return null;
    }
    let parsed;
    try {
        parsed = JSON.parse(value);
    } catch {
        return null;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
    }
    if (parsed.version !== 1) return null;
    if (!hasOnlyKeys(parsed, BINDING_FIELDS)) return null;
    if (!isValidLoginCredential(parsed.login_credential)) return null;
    if (!isValidBindingKey(parsed.key)) return null;
    if (!isValidUsername(parsed.username)) return null;
    const customKeys = parseCustomKeys(parsed.custom_keys);
    if (customKeys === null) return null;
    const rawGeneration = parsed.auth_generation;
    if (rawGeneration !== undefined && !isValidAuthGeneration(rawGeneration)) return null;
    const rawAttemptId = parsed.attempt_id;
    if (rawAttemptId !== undefined && !isValidAttemptId(rawAttemptId)) return null;
    const releasedAttempts = parseReleasedAttempts(parsed.released_attempts);
    if (releasedAttempts === null) return null;
    const relayOwnership = parseRelayOwnership(parsed.relay_ownership);
    if (relayOwnership === null) return null;
    return Object.freeze({
        loginCredential: parsed.login_credential,
        key: parsed.key,
        username: parsed.username,
        customKeys: Object.freeze(customKeys),
        authGeneration: rawGeneration === undefined ? '' : rawGeneration,
        attemptId: rawAttemptId === undefined ? '' : rawAttemptId,
        releasedAttempts: Object.freeze(releasedAttempts),
        relayOwnership: relayOwnership === undefined ? null : relayOwnership,
    });
}

module.exports = {
    BINDING_NAMESPACE,
    CUSTOM_SOURCE_NAMESPACE,
    MAX_CUSTOM_KEYS,
    MAX_AUTH_GENERATION,
    MAX_ATTEMPT_ID,
    MAX_RELEASED_ATTEMPTS,
    MAX_RELAY_HISTORY,
    serializeBindingRecord,
    parseBindingRecord,
    normalizeCustomKeys,
    newAuthGeneration,
    isValidAuthGeneration,
    isValidAttemptId,
    isValidBindingKey,
    isValidLoginCredential,
    isValidUsername,
    isFingerprint,
    parseRelayOwnership,
    serializeRelayOwnership,
};
