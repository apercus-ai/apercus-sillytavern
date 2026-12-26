'use strict';

// SillyTavern 服务端密钥库的网关连接记录适配器（B1 v3 网页授权）。
//
// 落位：apercus_gateway 命名空间（信封 JSON），经 ST 内部模块
// src/endpoints/secrets.js 的 SecretManager 读写（ST 1.17.0 口径：
// new SecretManager(directories).readSecret(name) / .writeSecret(name, value, label)
// / .deleteSecret(name)，value 必须是字符串）。writeSecret 每次追加新条目并
// 返回条目 id（secrets.js:203-221）；deleteSecret(name) 只删当前 active 条目，
// 并在仍有旧条目时重新激活其中一条。这是未文档化 API，ST 升级回归点；
// 导入结果缓存，进程内只裁决一次。
//
// 命名空间分工（B3 修订）：连接/刷新只写信封；ST Custom 源读取的原始 key
// （api_key_custom）只在用户于模型选择确认弹窗确认接入后，经
// writeCustomSourceKey 写入——不再随 connect/refresh 双写。logout 与查询面
// 401 仍清两命名空间（clearBinding），避免酒馆继续持有可用 key。
//
// 归属（S1/F2/I4）：api_key_custom 与其它 ST secret 共享命名空间，用户可能自己
// 填过 key。插件把写入过的 key 记在信封可选字段 custom_keys（≤8，string[]）；
// 清理用 getAllSecrets() 枚举全部条目（含 inactive），只删除“值 ∈ custom_keys
// ∪ 当前 key”的条目（deleteSecret(name, id)），用户自有值一律不动。
// I4：新 approved 覆盖信封前先按旧信封归属清掉插件自有 Custom 条目，新信封
// 不继承旧 custom_keys——否则换账号后 ST 仍用上一账号的 key 计费。refreshKey
// 是同一登录的 key 轮换，仍保留 custom_keys 供注销清理。信封损坏/读失败时
// 不猜归属、不触碰 Custom（approved 覆盖也 fail-closed）。writeSecret 返回的
// 条目 id 仍按 root 记在进程内 Map，但只作诊断，清理不再依赖 id。
//
// fail-closed 边界：stRoot 不存在 / 模块导入失败 / SecretManager 缺失 / 任何读写异常
// → readBinding 恒 null、write/clear/refresh 恒 false，绝不抛出到路由层。
// 写失败不置已授权。任何凭据值不进日志。

const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

const {
    BINDING_NAMESPACE,
    CUSTOM_SOURCE_NAMESPACE,
    MAX_CUSTOM_KEYS,
    MAX_RELAY_HISTORY,
    serializeBindingRecord,
    parseBindingRecord,
    normalizeCustomKeys,
    newAuthGeneration,
    isValidAttemptId,
    isValidBindingKey,
    isValidUsername,
    isFingerprint,
} = require('./binding-store');
const {
    GATEWAY_CUSTOM_BASE_URL,
    RELAY_BASE_URLS,
    isRelayFace,
    baseUrlForFace,
    relayTargetUrls,
} = require('./relay-config');
const {
    readSettingsState,
    clearCustomUrlIfMatch,
    urlClearUnresolved,
} = require('./settings-store');

function sha256Hex(value) {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function isValidRelayCredential(value) {
    return typeof value === 'string' && value.length >= 22 && value.length <= 512
        && /^[A-Za-z0-9_-]+$/.test(value);
}

function gatewayKeyValues(record) {
    const values = [];
    if (!record) return values;
    for (const value of [record.key].concat(Array.isArray(record.customKeys) ? record.customKeys : [])) {
        if (isValidBindingKey(value) && !values.includes(value)) values.push(value);
    }
    return values;
}

function relayFingerprints(record, includePendingNew) {
    const fps = [];
    if (!record || !record.relayOwnership) return fps;
    const ownership = record.relayOwnership;
    if (isFingerprint(ownership.active)) fps.push(ownership.active);
    if (includePendingNew !== false && ownership.pending && isFingerprint(ownership.pending.newFingerprint)) {
        if (!fps.includes(ownership.pending.newFingerprint)) fps.push(ownership.pending.newFingerprint);
    }
    for (const fp of ownership.history || []) {
        if (isFingerprint(fp) && !fps.includes(fp)) fps.push(fp);
    }
    return fps;
}

function relayOwnershipTargetUrls(ownership) {
    if (!ownership) return [];
    return typeof relayTargetUrls === 'function' ? relayTargetUrls(ownership) : [];
}

function relayPendingFingerprint(record) {
    if (!record || !record.relayOwnership || !record.relayOwnership.pending) return null;
    return record.relayOwnership.pending.newFingerprint || null;
}

function addHistory(ownership) {
    const history = [];
    if (ownership && isFingerprint(ownership.active)) history.push(ownership.active);
    for (const fp of ownership && ownership.history ? ownership.history : []) {
        if (isFingerprint(fp) && !history.includes(fp)) history.push(fp);
    }
    return history.slice(0, MAX_RELAY_HISTORY);
}

const SECRET_LABEL = 'apercus gateway binding';
const CUSTOM_SOURCE_LABEL = 'apercus gateway binding (custom source)';
// Custom 源应指向的数据面基址（与 UI 写入的 custom_url 同值）。
const GATEWAY_CUSTOM_URL = 'https://api.apercus.ai/v1';

// 默认加载器：动态 import ST 的 secrets 模块并取导出的 SecretManager 构造器；
// 未导出或形态不符返回 null。异常由调用方统一捕获（fail-closed）。
function defaultSecretManagerLoader(stRoot) {
    return async function load() {
        const moduleUrl = pathToFileURL(path.join(stRoot, 'src', 'endpoints', 'secrets.js')).href;
        const mod = await import(moduleUrl);
        const Manager = mod && mod.SecretManager;
        return typeof Manager === 'function' ? Manager : null;
    };
}

// directories 形态守卫：身份只来自 ST 注入的 req.user.directories（含非空 root），
// 其他形态一律拒绝。
function validDirectories(directories) {
    return directories !== null && typeof directories === 'object'
        && typeof directories.root === 'string' && directories.root.length > 0;
}

function createSecretBindingAdapter(options) {
    const config = options || {};
    const stRoot = typeof config.stRoot === 'string' && config.stRoot.length > 0
        ? config.stRoot
        : path.resolve(__dirname, '..', '..'); // 插件位于 <ST>/plugins/apercus-gateway
    const secretManagerLoader = typeof config.secretManagerLoader === 'function'
        ? config.secretManagerLoader
        : defaultSecretManagerLoader(stRoot);
    // 测试注入缝：生产固定使用 settings-store 的真实读取/原子写。
    const settingsStateReader = typeof config.settingsStateReader === 'function'
        ? config.settingsStateReader
        : readSettingsState;
    const settingsUrlClearer = typeof config.settingsUrlClearer === 'function'
        ? config.settingsUrlClearer
        : clearCustomUrlIfMatch;

    // 进程内归属表：root → 最近一次 writeCustomSourceKey 写入的条目 id。
    // 不持久化、不进信封、不进日志；map 为空时仍按值比较清理。
    const customSourceWriteIds = new Map();
    // H3：Custom 同步待修复标记（root → true，仅内存）。refreshKey 已刷新信封、
    // 但把插件自有 Custom 活动值同步成新 key 失败时记录；后续 /status 探活
    // 调 retryCustomSync 重试，成功或确认无需同步（用户自值/已是新 key）后清除。
    const customSyncPending = new Map();

    // 导入 promise 缓存：并发首访共享同一 in-flight 导入；导入失败缓存 null
    // （fail-closed：恒未绑定、不半开），绝不抛出。
    let cachedLoad = null;
    function loadSecretManager() {
        if (!cachedLoad) {
            cachedLoad = Promise.resolve()
                .then(() => secretManagerLoader())
                .then((loaded) => (typeof loaded === 'function' ? loaded : null))
                .catch(() => null);
        }
        return cachedLoad;
    }

    // 读记录：信封 → parseBindingRecord → 冻结 {loginCredential,key,username} 或 null。
    async function readBinding(directories) {
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) return null;
        try {
            const manager = new Manager(directories);
            if (typeof manager.readSecret !== 'function') return null;
            const raw = await manager.readSecret(BINDING_NAMESPACE);
            return parseBindingRecord(raw);
        } catch {
            return null;
        }
    }

    // G8：需要区分“没有信封”（empty，幂等路径）与“读/解析失败”（不能把未知
    // 归属报成清理成功）。只供 /release-custom-key 这类需要如实回答的路径使用；
    // 其他读取仍走 readBinding 的 fail-closed null。
    async function readBindingState(directories) {
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) return { status: 'error' };
        try {
            const manager = new Manager(directories);
            if (typeof manager.readSecret !== 'function') return { status: 'error' };
            const raw = await manager.readSecret(BINDING_NAMESPACE);
            if (raw === null || raw === undefined || raw === '') return { status: 'empty' };
            const record = parseBindingRecord(raw);
            if (!record) return { status: 'invalid' };
            return { status: 'ok', record };
        } catch {
            return { status: 'error' };
        }
    }

    // 惰性回填：给一条没有 auth_generation 的老信封铸一个。调用方必须在 root
    // 锁内调用，并在锁内重读过记录、确认仍缺该字段（否则两个标签并发首次
    // 走到这里会各铸一个，后写覆盖先写、先拿到的那个当场失效）。
    // 只补这一个字段，其余键原样重序列化；凭据已被换掉则放弃（不覆盖新绑定）。
    // 返回补上的代际；不需要补或写失败返回空串。
    async function backfillAuthGeneration(directories, expectedLoginCredential) {
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) return '';
        try {
            const manager = new Manager(directories);
            if (typeof manager.readSecret !== 'function'
                || typeof manager.writeSecret !== 'function') {
                return '';
            }
            const current = parseBindingRecord(await manager.readSecret(BINDING_NAMESPACE));
            if (!current) return '';
            // 凭据比对必须在「已有代际就直接返回」之前：否则并发重绑后，本请求
            // 会拿到新绑定的代际并当作自己的，调用方再把这份代际与旧 username
            // 一起报出去——两个标签各自持有一个真实代际，却指向不同的账号。
            if (typeof expectedLoginCredential === 'string'
                && current.loginCredential !== expectedLoginCredential) {
                return '';
            }
            if (current.authGeneration !== '') return current.authGeneration;
            const generation = newAuthGeneration();
            const serialized = serializeBindingRecord({
                loginCredential: current.loginCredential,
                key: current.key,
                username: current.username,
                customKeys: current.customKeys,
                authGeneration: generation,
                attemptId: current.attemptId,
                releasedAttempts: current.releasedAttempts,
                relayOwnership: current.relayOwnership,
            });
            if (!serialized) return '';
            await manager.writeSecret(BINDING_NAMESPACE, serialized, SECRET_LABEL);
            return generation;
        } catch {
            return '';
        }
    }

    // 写记录（approved 领取后调用）：只写信封。api_key_custom 不在此写入——
    // 它只在 B3 模型接入确认路由（apply-model）里按用户确认写入。
    // I4 多账号：新 approved 覆盖活动信封前，先按旧信封 custom_keys ∪ 旧 key
    // 清掉插件自有的 Custom 条目（用户自有值不动）。否则 B 登录后信封指向 B，
    // ST Custom 仍持有 A 的 key，生成会继续记费到 A。新信封不再继承旧
    // custom_keys；旧信封损坏/读失败时归属未知，拒绝覆盖（fail-closed）。
    // J5：同账号同 key 重连（approved 重放/重复登录）例外——Custom 活动值可能
    // 正是这个 key，按旧归属清理会删掉刚确认可用的凭据；此时保留旧
    // custom_keys 与 Custom 条目、只重写信封（credential 可更新）。
    async function writeBinding(directories, record) {
        if (!record || typeof record !== 'object') return false;
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) return false;
        try {
            const manager = new Manager(directories);
            if (typeof manager.writeSecret !== 'function') return false;
            const requested = normalizeCustomKeys(record.customKeys);
            if (requested === null) return false;
            if (typeof manager.readSecret !== 'function') {
                // 无法读取旧信封 = 无法证明 Custom 归属：拒绝覆盖（fail-closed）。
                return false;
            }
            let previous = null;
            let raw;
            try {
                raw = await manager.readSecret(BINDING_NAMESPACE);
            } catch {
                // 旧信封读失败：无法证明 Custom 归属，覆盖会遗留旧 key。
                return false;
            }
            if (raw !== null && raw !== undefined && raw !== '') {
                previous = parseBindingRecord(raw);
                if (!previous) return false;
            }
            let sameKeySameUser = false;
            if (previous) {
                sameKeySameUser = previous.key === record.key
                    && previous.username === record.username;
                if (!sameKeySameUser) {
                    const oldKeys = gatewayKeyValues(previous);
                    const oldFingerprints = relayFingerprints(previous);
                    let cleaned;
                    try {
                        cleaned = await clearCustomSourceEntries(manager, oldKeys, oldFingerprints);
                    } catch {
                        cleaned = { ok: false, cleared: false };
                    }
                    // 旧插件条目未清干净：不覆盖信封（保留旧归属供重试/注销）。
                    if (!cleaned || cleaned.cleared !== true) return false;
                    const oldTargets = relayOwnershipTargetUrls(previous.relayOwnership);
                    if (oldTargets.length > 0) {
                        let urlCleared;
                        try {
                            urlCleared = await settingsUrlClearer(directories, oldTargets);
                        } catch {
                            urlCleared = { ok: false, matched: true, readable: false };
                        }
                        if (urlClearUnresolved(urlCleared)) return false;
                    }
                }
            }
            // J5：同 key 时保留旧归属（旧 Custom 条目未清理），信封必须继续记录
            // 这些 key，否则 logout/失效清理将失去归属依据。
            let envelopeKeys = requested;
            if (sameKeySameUser) {
                envelopeKeys = [];
                for (const key of previous.customKeys.concat(requested)) {
                    if (isValidBindingKey(key) && !envelopeKeys.includes(key)) envelopeKeys.push(key);
                }
            }
            const bounded = await boundCustomKeys(manager, envelopeKeys);
            // 淘汰清理失败且保留后装不下：拒绝写入并带 warn（旧信封原样保留）。
            if (!bounded.ok) return { ok: false, warn: bounded.warn };
            // 换账号/换 key 的重绑铸新代际（UI 靠它区分已完成的重绑与在途摘要
            // 请求）；同账号同 key 重连保留既有代际（若老信封无代际则补铸），
            // 使旧 attempt 在重连后即使经过服务重启仍能用原 auth_generation 核对
            // 同一绑定。同一绑定内的其他写入一律原样透传旧值。
            const sameBindingGeneration = sameKeySameUser && previous.authGeneration
                ? previous.authGeneration
                : newAuthGeneration();
            const serialized = serializeBindingRecord({
                loginCredential: record.loginCredential,
                key: record.key,
                username: record.username,
                customKeys: bounded.keys,
                authGeneration: sameBindingGeneration,
                // 同账号同 key 重连保留当前接入令牌，旧标签页仍可清理这次待完成
                // 接入；换账号/换 key 清空，旧令牌清理按 superseded 跳过。
                attemptId: sameKeySameUser && previous ? previous.attemptId : '',
                // 已取消 attempt 墓碑不随换账号/换 key 丢弃：迟到旧 attempt 在
                // 重启后仍必须被拒绝，不能命中新绑定重新写 pending/key。
                releasedAttempts: previous ? previous.releasedAttempts : [],
                // 同账号同 key 重连保留既有 relay 归属；换账号/换 key 不继承。
                relayOwnership: sameKeySameUser ? previous.relayOwnership : null,
            });
            if (!serialized) return false;
            await manager.writeSecret(BINDING_NAMESPACE, serialized, SECRET_LABEL);
            // 部分淘汰清理失败但新信封已写入：返回结构化 warn 供调用方展示，
            // 语义仍是“已写入”（ok:true）。
            return bounded.warn ? { ok: true, warn: bounded.warn } : true;
        } catch {
            return false;
        }
    }

    // I8：信封命名空间按 id 逐条删除。ST 1.17.0 的 deleteSecret(name) 只删
    // active 条目，并在仍有旧条目时重新激活其中一条（secrets.js:203-247、
    // 373）——无 id 循环会在删除 active 后短暂/反复复活历史条目（崩溃残留）。
    // getAllSecrets() 枚举全部条目（含 inactive），先删 inactive、最后删
    // active，避免中途重新激活；删除/枚举失败一律报告失败，不假成功。
    async function deleteEnvelopeNamespace(manager) {
        if (typeof manager.getAllSecrets !== 'function'
            || typeof manager.deleteSecret !== 'function') {
            return false;
        }
        let secrets;
        try {
            secrets = manager.getAllSecrets();
        } catch {
            return false;
        }
        if (!secrets || typeof secrets !== 'object') return false;
        const entries = secrets[BINDING_NAMESPACE];
        if (entries === undefined || entries === null) return true;
        // 兼容简化的旧测试存储：整个命名空间就是一个活动字符串。
        if (typeof entries === 'string') {
            try {
                await manager.deleteSecret(BINDING_NAMESPACE);
            } catch {
                return false;
            }
        } else if (Array.isArray(entries)) {
            const targets = [];
            for (const entry of entries) {
                if (!entry || typeof entry !== 'object') return false;
                if (typeof entry.id !== 'string' && typeof entry.id !== 'number') return false;
                targets.push({ id: entry.id, active: entry.active === true });
            }
            // inactive 先删、active 最后：任何中间态都不会另选条目成为 active。
            targets.sort((a, b) => (a.active === b.active ? 0 : (a.active ? 1 : -1)));
            for (const target of targets) {
                try {
                    await manager.deleteSecret(BINDING_NAMESPACE, target.id);
                } catch {
                    return false;
                }
            }
        } else {
            return false;
        }
        // 删除后重新枚举确认命名空间已空；读失败不得报成功。
        try {
            secrets = manager.getAllSecrets();
        } catch {
            return false;
        }
        if (!secrets || typeof secrets !== 'object') return false;
        const remaining = secrets[BINDING_NAMESPACE];
        if (remaining === undefined || remaining === null) return true;
        if (typeof remaining === 'string') return remaining.length === 0;
        if (Array.isArray(remaining)) return remaining.length === 0;
        return false;
    }

    // F2 归属清理：用 getAllSecrets() 枚举 api_key_custom 的全部条目（含 ST 已
    // 停用的历史条目），按条目 id 调 deleteSecret(name, id) 删除“值 ∈ keys”的
    // 每一条。用户自有值（不在 keys 里）一律不动。删除后重新枚举确认没有插件
    // 值残留。
    // G8：返回 {ok, cleared} 区分“操作没做成”（ok:false，无法确认）与“做了但
    // 仍有残留”（ok:true, cleared:false）；任何读/枚举/删除失败都 fail-closed
    // 到 ok:false，不把未知状态报成清干净。
    function isOwnedCustomValue(value, keys, fingerprints) {
        if (typeof value !== 'string') return false;
        if (keys.includes(value)) return true;
        return fingerprints.includes(sha256Hex(value));
    }

    async function readCustomEntries(manager) {
        if (typeof manager.getAllSecrets !== 'function') return { ok: false };
        let secrets;
        try {
            secrets = manager.getAllSecrets();
        } catch {
            return { ok: false };
        }
        if (!secrets || typeof secrets !== 'object') return { ok: false };
        const entries = secrets[CUSTOM_SOURCE_NAMESPACE];
        if (entries === undefined || entries === null) {
            return { ok: true, kind: 'empty', entries: [] };
        }
        if (typeof entries === 'string') {
            return {
                ok: true,
                kind: 'string',
                entries: [{ id: null, value: entries, active: true }],
            };
        }
        if (!Array.isArray(entries)) return { ok: false };
        const result = [];
        for (const entry of entries) {
            if (!entry || typeof entry !== 'object') return { ok: false };
            if (typeof entry.value !== 'string') return { ok: false };
            result.push({
                id: entry.id,
                value: entry.value,
                active: entry.active === true,
            });
        }
        return { ok: true, kind: 'array', entries: result };
    }

    async function clearCustomSourceEntries(manager, keys, fingerprints) {
        if (typeof manager.getAllSecrets !== 'function'
            || typeof manager.deleteSecret !== 'function') {
            return { ok: false, cleared: false };
        }
        const keyList = Array.isArray(keys) ? keys : [];
        const fpList = Array.isArray(fingerprints) ? fingerprints : [];
        const current = await readCustomEntries(manager);
        if (!current.ok) return { ok: false, cleared: false };
        if (current.entries.length === 0) return { ok: true, cleared: true };
        const targets = current.entries.filter((entry) => isOwnedCustomValue(entry.value, keyList, fpList));
        // inactive 先删、active 最后，避免 ST deleteSecret 删除 active 时重新激活
        // 尚未删除的插件历史条目。
        targets.sort((a, b) => (a.active === b.active ? 0 : (a.active ? 1 : -1)));
        for (const target of targets) {
            try {
                if (target.id === undefined || target.id === null) {
                    await manager.deleteSecret(CUSTOM_SOURCE_NAMESPACE);
                } else {
                    await manager.deleteSecret(CUSTOM_SOURCE_NAMESPACE, target.id);
                }
            } catch {
                return { ok: false, cleared: false };
            }
        }
        // 重新枚举：只要还残留任一插件值（active 或 inactive）就算未清干净。
        const after = await readCustomEntries(manager);
        if (!after.ok) return { ok: false, cleared: false };
        const clean = after.entries.every((entry) => !isOwnedCustomValue(entry.value, keyList, fpList));
        return { ok: true, cleared: clean };
    }

    // G5：custom_keys 上限 MAX_CUSTOM_KEYS。淘汰最旧条目之前先清掉该值对应的
    // Custom secret 条目；清理失败（枚举/删除失败或仍有残留）时保留该 key，
    // 不丢归属。保留后若仍超过上限，则拒绝本次写入（{ok:false}，调用方不得
    // 序列化超限信封）。返回 {ok, keys, warn}。
    async function boundCustomKeys(manager, orderedKeys) {
        if (orderedKeys.length <= MAX_CUSTOM_KEYS) {
            return { ok: true, keys: orderedKeys.slice(), warn: null };
        }
        const overflow = orderedKeys.length - MAX_CUSTOM_KEYS;
        const candidates = orderedKeys.slice(0, overflow);
        const kept = orderedKeys.slice(overflow);
        const retained = [];
        let cleanupFailed = false;
        for (const key of candidates) {
            let result = { ok: false, cleared: false };
            try {
                result = await clearCustomSourceEntries(manager, [key]);
            } catch {
                result = { ok: false, cleared: false };
            }
            if (result && result.cleared === true) continue; // 已清掉，可安全淘汰
            cleanupFailed = true;
            retained.push(key); // 清不掉：保留归属
        }
        const bounded = retained.concat(kept);
        if (bounded.length > MAX_CUSTOM_KEYS) {
            // 保留了清不掉的旧 key，无法在不丢归属的前提下装进 schema。
            return { ok: false, keys: orderedKeys.slice(), warn: 'custom_keys_evict_failed' };
        }
        return {
            ok: true,
            keys: bounded,
            warn: cleanupFailed ? 'custom_keys_evict_failed' : null,
        };
    }

    // 公开入口：keys 只接受 string[]（单个合法 key 兼容为 [key]）；空列表视为
    // 无需清理。返回 {ok, cleared}（G8）；非法形态/目录/管理器 → ok:false。
    async function clearCustomSourceKey(directories, keys) {
        const list = typeof keys === 'string' ? [keys] : keys;
        if (!Array.isArray(list) || list.length > MAX_CUSTOM_KEYS + 1) {
            return { ok: false, cleared: false };
        }
        const unique = [];
        for (const key of list) {
            if (!isValidBindingKey(key)) return { ok: false, cleared: false };
            if (!unique.includes(key)) unique.push(key);
        }
        if (unique.length === 0) return { ok: true, cleared: true };
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) return { ok: false, cleared: false };
        try {
            const manager = new Manager(directories);
            const result = await clearCustomSourceEntries(manager, unique);
            if (result.cleared) {
                customSourceWriteIds.delete(directories.root);
                // H3：Custom 已清干净，没有待同步的插件值。
                customSyncPending.delete(directories.root);
            }
            return result;
        } catch {
            return { ok: false, cleared: false };
        }
    }

    // 退出登录 / 失效清理（F2）：先辨明信封状态，再按信封 custom_keys ∪ 当前
    // key 清 Custom 的插件自有条目；custom 清理失败 → 不删信封（保留归属依据
    // 供重试，返回 {envelope:false,custom:false}，绝不把“没清干净”报成成功）。
    // H6：信封损坏/读失败时无法识别 Custom 归属，不猜、不删信封——返回
    // {envelope:false,custom:false}（logout 因此 502，引导门户 revoke-all 兜底）。
    // 只有 empty（确实没有信封，Custom 无插件记录）才只删信封并报 custom:true。
    async function clearBinding(directories) {
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) {
            return { envelope: false, custom: false };
        }
        try {
            const manager = new Manager(directories);
            if (typeof manager.deleteSecret !== 'function') {
                return { envelope: false, custom: false };
            }
            const state = await readBindingState(directories);
            if (state.status !== 'ok' && state.status !== 'empty') {
                // invalid / error：归属未知，不删信封、不触碰 Custom。
                return { envelope: false, custom: false };
            }
            const keys = [];
            const fingerprints = [];
            let urlUnresolved = false;
            const fixedTargets = Array.isArray(RELAY_BASE_URLS) ? RELAY_BASE_URLS : [];
            if (state.status === 'ok') {
                for (const key of gatewayKeyValues(state.record)) keys.push(key);
                for (const fp of relayFingerprints(state.record)) fingerprints.push(fp);
                // 先尝试原子清插件写入的 relay URL（仅 settings 可读且精确匹配）；
                // 不可读/写失败不得跳过后续清理插件 secret，但必须按未确认处理。
                const targets = Array.from(new Set(
                    fixedTargets.concat(relayOwnershipTargetUrls(state.record.relayOwnership)),
                ));
                if (targets.length > 0) {
                    try {
                        const urlResult = await settingsUrlClearer(directories, targets);
                        if (urlClearUnresolved(urlResult)) urlUnresolved = true;
                    } catch { urlUnresolved = true; }
                }
            } else if (fixedTargets.length > 0) {
                // 空信封仍尝试清固定 relay URL：覆盖上一轮清 URL 失败但信封已删
                // 的残留（否则启动与后续 logout 都没有归属记录可重试）。settings
                // 不可读时没有归属证据，不得据此把从未用过 relay 的退出判成
                // customUncertain（UI 会据此强清用户自己的 Custom 配置）。
                try {
                    const urlResult = await settingsUrlClearer(directories, fixedTargets);
                    if (urlClearUnresolved(urlResult)
                        && !(urlResult && urlResult.readable === false)) {
                        urlUnresolved = true;
                    }
                } catch { urlUnresolved = true; }
            }
            const custom = await clearCustomSourceEntries(manager, keys, fingerprints);
            if (custom.cleared !== true) {
                // custom 未清干净（失败或仍有残留）：信封必须保留（否则下次
                // 清理失去归属依据）。
                return { envelope: false, custom: false };
            }
            // W10：信封不存在时没有归属依据。若 Custom 命名空间仍有条目，
            // 无法证明其中没有残留的插件 key → 标记 uncertain；调用方据此
            // 报告 custom_cleared:false 并强制清空 URL，而不是假定已清。
            let customUncertain = false;
            if (state.status === 'empty' && typeof manager.getAllSecrets === 'function') {
                try {
                    const secrets = manager.getAllSecrets();
                    const entries = secrets && typeof secrets === 'object'
                        ? secrets[CUSTOM_SOURCE_NAMESPACE]
                        : undefined;
                    customUncertain = entries !== undefined && entries !== null
                        && !(Array.isArray(entries) && entries.length === 0);
                } catch {
                    customUncertain = true;
                }
            }
            if (state.status === 'ok' && urlUnresolved) {
                // settings 不可读或 relay URL 清理失败：URL 可能仍指向插件中继，
                // 保留信封与 relay_ownership 供重启/重试继续清理，不谎报已退出。
                return { envelope: false, custom: true, customUncertain: true };
            }
            const envelope = await deleteEnvelopeNamespace(manager);
            if (envelope) {
                // H3：信封已清，待同步标记不再有意义。
                customSyncPending.delete(directories.root);
            }
            return (customUncertain || urlUnresolved)
                ? { envelope, custom: true, customUncertain: true }
                : { envelope, custom: true };
        } catch {
            return { envelope: false, custom: false };
        }
    }

    // key 重置后刷新（F2/F3）：保留既有 login_credential（除非调用方要求核对
    // expectedLoginCredential），替换 key；custom_keys 并入新 key（保留旧 key，
    // 注销时能清掉 ST 里已 inactive 的旧条目）。
    // - credential 与 expected 不同 → {conflict:true}，不写任何东西（慢请求不得
    //   把上一账号的刷新落到新登录上）。
    // - 信封写失败 → {envelope:false,custom:false}，旧信封不动（fail-closed）。
    // - Custom 活动值属于插件 keys → 同步写新 key；同步失败只记 custom:false，
    //   信封刷新保留（core best-effort，不因此推翻登录刷新）。
    // 返回 {envelope, custom, conflict}。
    async function refreshKey(directories, key, username, options) {
        const expected = options && typeof options.expectedLoginCredential === 'string'
            ? options.expectedLoginCredential
            : null;
        if (!isValidBindingKey(key) || !isValidUsername(username)) {
            return { envelope: false, custom: false, conflict: false };
        }
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) {
            return { envelope: false, custom: false, conflict: false };
        }
        try {
            const manager = new Manager(directories);
            if (typeof manager.readSecret !== 'function'
                || typeof manager.writeSecret !== 'function') {
                return { envelope: false, custom: false, conflict: false };
            }
            const raw = await manager.readSecret(BINDING_NAMESPACE);
            const current = parseBindingRecord(raw);
            if (!current) return { envelope: false, custom: false, conflict: false };
            if (expected !== null && current.loginCredential !== expected) {
                return { envelope: false, custom: false, conflict: true };
            }
            const customKeys = [];
            for (const item of current.customKeys.concat([current.key, key])) {
                if (isValidBindingKey(item) && !customKeys.includes(item)) {
                    customKeys.push(item);
                }
            }
            // 保留最近使用的 MAX_CUSTOM_KEYS 个（新 key 必须在列；最旧的可被
            // 挤出，避免 schema 超限导致信封写不进去）。G5：挤出前先清掉该值
            // 对应的 Custom 条目；清不掉的 key 保留归属，装不下则拒绝写入。
            const boundedResult = await boundCustomKeys(manager, customKeys);
            if (!boundedResult.ok) {
                return {
                    envelope: false,
                    custom: false,
                    conflict: false,
                    warn: boundedResult.warn,
                };
            }
            const bounded = boundedResult.keys;
            const serialized = serializeBindingRecord({
                loginCredential: current.loginCredential,
                key,
                username,
                customKeys: bounded,
                // key 轮换不是重绑：代际必须原样保留，否则每次刷新都像换了账号，
                // UI 会把已渲染的摘要误判为过期。
                authGeneration: current.authGeneration,
                attemptId: current.attemptId,
                releasedAttempts: current.releasedAttempts,
                // 所有信封重序列化路径必须完整保留 relay_ownership。
                relayOwnership: current.relayOwnership,
            });
            if (!serialized) return { envelope: false, custom: false, conflict: false };
            await manager.writeSecret(BINDING_NAMESPACE, serialized, SECRET_LABEL);

            let custom = true;
            try {
                const settings = await settingsStateReader(directories);
                // gateway-key 写入前置：settings 可读、无 relay 归属且处于 chat 网关模式。
                const chatMode = settings.readable === true
                    && current.relayOwnership === null
                    && settings.customUrl === GATEWAY_CUSTOM_URL;
                if (!chatMode) {
                    custom = false;
                    if (settings.readable !== true) {
                        customSyncPending.set(directories.root, true);
                    } else if (current.relayOwnership !== null) {
                        // relay 模式下绝不把网关 key 同步写进 Custom；若意外发现
                        // 网关 key 条目，按归属清理并读回，失败 fail-closed。
                        const cleaned = await clearCustomSourceEntries(
                            manager, gatewayKeyValues(current), [],
                        );
                        if (!cleaned.ok || !cleaned.cleared) {
                            customSyncPending.set(directories.root, true);
                        } else {
                            customSyncPending.delete(directories.root);
                        }
                    } else if (settings.customUrl !== GATEWAY_CUSTOM_URL) {
                        customSyncPending.set(directories.root, true);
                    }
                } else {
                    let active = null;
                    let activeReadFailed = false;
                    try {
                        active = await manager.readSecret(CUSTOM_SOURCE_NAMESPACE);
                    } catch {
                        active = null;
                        activeReadFailed = true;
                        custom = false;
                        customSyncPending.set(directories.root, true);
                    }
                    if (!activeReadFailed) {
                        const activeEmpty = active === null || active === undefined || active === '';
                        const activeOwned = !activeEmpty
                            && (current.customKeys.includes(active) || active === current.key);
                        if ((activeOwned && active !== key) || activeEmpty) {
                            // chat 网关模式且 active 为空/插件旧值：写入新网关 key 并读回。
                            try {
                                const id = await manager.writeSecret(
                                    CUSTOM_SOURCE_NAMESPACE, key, CUSTOM_SOURCE_LABEL,
                                );
                                if (id !== undefined && id !== null) {
                                    customSourceWriteIds.set(directories.root, id);
                                } else {
                                    customSourceWriteIds.delete(directories.root);
                                }
                                const after = await manager.readSecret(CUSTOM_SOURCE_NAMESPACE);
                                if (after === key) {
                                    customSyncPending.delete(directories.root);
                                } else {
                                    custom = false;
                                    customSyncPending.set(directories.root, true);
                                }
                            } catch {
                                custom = false;
                                customSyncPending.set(directories.root, true);
                            }
                        } else if (activeOwned || active === key) {
                            customSyncPending.delete(directories.root);
                        } else {
                            // 用户自有值：不再有待同步的插件值，绝不覆盖。
                            customSyncPending.delete(directories.root);
                        }
                    }
                }
            } catch {
                custom = false;
                customSyncPending.set(directories.root, true);
            }
            return boundedResult.warn
                ? { envelope: true, custom, conflict: false, warn: boundedResult.warn }
                : { envelope: true, custom, conflict: false };
        } catch {
            return { envelope: false, custom: false, conflict: false };
        }
    }

    // 安全前置读：用户当前 ST settings 里的 custom_url（只读、不缓存）。
    // ST 的 Custom provider 按请求体里的 custom_url 带 api_key_custom 出站，
    // 所以插件在把网关 key 物化进 api_key_custom 之前要知道它会被发往哪里。
    // 返回：
    //   - 字符串（含空串）：settings.json 可读，custom_url 缺失时为空串；
    //   - null：文件缺失/损坏/读失败——调用方按“无法判定”处理，不据此拒绝。
    async function readCustomUrl(directories) {
        if (!validDirectories(directories)) return null;
        try {
            const raw = await fs.readFile(path.join(directories.root, 'settings.json'), 'utf8');
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') return null;
            // ST 1.17/1.19 的 settings.json 把 Custom 源 URL 放在 oai_settings 下
            // （已对 1.19.1 实机文件核对）；顶层平铺只是旧 fixture 的形状。
            const settings = parsed.oai_settings && typeof parsed.oai_settings === 'object'
                ? parsed.oai_settings
                : parsed;
            return typeof settings.custom_url === 'string' ? settings.custom_url : '';
        } catch {
            return null;
        }
    }

    // B3 模型接入确认：写 ST Custom 源读取的 api_key_custom，并把该 key 记入
    // 信封 custom_keys——注销/失效清理据此识别插件自有条目。
    //
    // G1 写入顺序与回滚：
    //   1. 重新读取当前信封，**以信封里的 key 为准**；调用方传入的 key 与它
    //      不一致（慢请求落在 key 刷新之后）→ conflict（409），不写任何东西。
    //   2. 先写归属：信封 custom_keys 先加入该 key（必要时先清理淘汰项）。
    //   3. 再写 Custom 值；若 Custom 写失败 → best-effort 把信封 custom_keys
    //      回滚到本次调用前的列表（本次写入前就已列出的，保留原归属）。
    // 返回 {ok, conflict, customWritten, envelopeWritten}：
    //   - ok:false + customWritten:false + envelopeWritten:false → 可回滚的
    //     完全未写；
    //   - ok:false + envelopeWritten:true → 归属已写/未能回滚，结果不确定
    //     （core 映射 502 custom_source_write_partial）。
    // - expectedLoginCredential 与当前信封不符 → conflict（F3）。
    // - key 已在 custom_keys 且 Custom 活动值就是它 → 幂等成功，不再调
    //   writeSecret（ST 同值重复 append 会累积历史条目）。
    // - 信封缺失/不可解析 → 失败（无归属记录，不写 Custom）。
    async function writeCustomSourceKey(directories, key, options) {
        const expected = options && typeof options.expectedLoginCredential === 'string'
            ? options.expectedLoginCredential
            : null;
        const requestedAttemptId = options && options.attemptId !== undefined
            ? options.attemptId
            : undefined;
        if (requestedAttemptId !== undefined && requestedAttemptId !== ''
            && !isValidAttemptId(requestedAttemptId)) {
            return { ok: false, conflict: false, customWritten: false, envelopeWritten: false };
        }
        let envelopeWritten = false;
        let customWritten = false;
        if (!isValidBindingKey(key)) {
            return { ok: false, conflict: false, customWritten, envelopeWritten };
        }
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) {
            return { ok: false, conflict: false, customWritten, envelopeWritten };
        }
        try {
            const manager = new Manager(directories);
            if (typeof manager.readSecret !== 'function'
                || typeof manager.writeSecret !== 'function') {
                return { ok: false, conflict: false, customWritten, envelopeWritten };
            }
            const raw = await manager.readSecret(BINDING_NAMESPACE);
            const current = parseBindingRecord(raw);
            if (!current) {
                return { ok: false, conflict: false, customWritten, envelopeWritten };
            }
            if (expected !== null && current.loginCredential !== expected) {
                return { ok: false, conflict: true, customWritten, envelopeWritten };
            }
            // G1：当前信封 key 才是要写入 Custom 的值；调用方 key 只做一致性
            // 核对。账号切换/刷新后慢请求的参数 key 不得落进新登录。
            const bindingKey = current.key;
            if (key !== bindingKey) {
                return { ok: false, conflict: true, customWritten, envelopeWritten };
            }
            // 所有 gateway-key 写入必须证明 settings 可读且处于 chat 网关模式
            // （无 relay 归属、custom_url 精确等于网关 base）；否则 fail-closed。
            const settings = await settingsStateReader(directories);
            if (settings.readable !== true) {
                return {
                    ok: false, conflict: false, customWritten: false, envelopeWritten: false,
                    reason: 'settings_unreadable',
                };
            }
            if (current.relayOwnership !== null || settings.customUrl !== GATEWAY_CUSTOM_URL) {
                return {
                    ok: false, conflict: false, customWritten: false, envelopeWritten: false,
                    reason: current.relayOwnership !== null ? 'relay_mode' : 'custom_target_mismatch',
                };
            }
            let active = null;
            try {
                active = await manager.readSecret(CUSTOM_SOURCE_NAMESPACE);
            } catch {
                return { ok: false, conflict: false, customWritten, envelopeWritten };
            }
            const alreadyListed = current.customKeys.includes(bindingKey);
            const originalCustomKeys = current.customKeys.slice();
            const desiredAttemptId = requestedAttemptId !== undefined
                ? requestedAttemptId
                : current.attemptId;
            const attemptChanged = (desiredAttemptId || '') !== (current.attemptId || '');
            // 第一步：写归属（custom_keys）与当前接入令牌，再写 Custom 值。
            if (!alreadyListed || attemptChanged) {
                let envelopeKeys = originalCustomKeys;
                if (!alreadyListed) {
                    const desired = originalCustomKeys.concat(bindingKey);
                    const bounded = await boundCustomKeys(manager, desired);
                    if (!bounded.ok) {
                        return {
                            ok: false,
                            conflict: false,
                            customWritten: false,
                            envelopeWritten: false,
                            reason: bounded.warn,
                            warn: bounded.warn,
                        };
                    }
                    envelopeKeys = bounded.keys;
                }
                const serialized = serializeBindingRecord({
                    loginCredential: current.loginCredential,
                    key: bindingKey,
                    username: current.username,
                    customKeys: envelopeKeys,
                    // 接模型改的是 Custom 归属，不是身份：代际透传。
                    authGeneration: current.authGeneration,
                    attemptId: desiredAttemptId,
                    releasedAttempts: current.releasedAttempts,
                    // 所有信封重序列化路径必须保留 relay_ownership。
                    relayOwnership: current.relayOwnership,
                });
                if (!serialized) {
                    return { ok: false, conflict: false, customWritten, envelopeWritten };
                }
                await manager.writeSecret(BINDING_NAMESPACE, serialized, SECRET_LABEL);
                envelopeWritten = true;
            } else {
                // 归属此前已记录且接入令牌未变（本次没有新增信封写入），但仍是“已归属”。
                envelopeWritten = true;
            }
            // 第二步：写 Custom 值。
            if (active !== bindingKey) {
                try {
                    const id = await manager.writeSecret(
                        CUSTOM_SOURCE_NAMESPACE, bindingKey, CUSTOM_SOURCE_LABEL,
                    );
                    if (id !== undefined && id !== null) {
                        customSourceWriteIds.set(directories.root, id);
                    } else {
                        customSourceWriteIds.delete(directories.root);
                    }
                    const verifyActive = await manager.readSecret(CUSTOM_SOURCE_NAMESPACE);
                    if (verifyActive !== bindingKey) {
                        return {
                            ok: false, conflict: false, customWritten: false,
                            envelopeWritten, reason: 'custom_source_write_failed',
                        };
                    }
                    customWritten = true;
                    // H3：Custom 已指向当前信封 key，没有待修复项。
                    customSyncPending.delete(directories.root);
                } catch {
                    // H3：Custom 活动值仍是插件旧 key 时记录待修复（下一次
                    // /status 探活重试）；用户自有值失败不设待修复标记。
                    if (typeof active === 'string' && active.length > 0
                        && (current.customKeys.includes(active) || active === current.key)) {
                        customSyncPending.set(directories.root, true);
                    }
                    // Custom 写失败：best-effort 回滚本次新增的归属记录。
                    let rolledBack = alreadyListed;
                    if (!alreadyListed) {
                        let rollbackSerialized = null;
                        try {
                            rollbackSerialized = serializeBindingRecord({
                                loginCredential: current.loginCredential,
                                key: bindingKey,
                                username: current.username,
                                customKeys: originalCustomKeys,
                                // 回滚只还原 Custom 归属，不动身份：代际与本次接入令牌透传。
                                authGeneration: current.authGeneration,
                                attemptId: desiredAttemptId,
                                releasedAttempts: current.releasedAttempts,
                                // 所有信封重序列化路径必须保留 relay_ownership。
                                relayOwnership: current.relayOwnership,
                            });
                        } catch {
                            rollbackSerialized = null;
                        }
                        if (rollbackSerialized) {
                            try {
                                await manager.writeSecret(
                                    BINDING_NAMESPACE, rollbackSerialized, SECRET_LABEL,
                                );
                                rolledBack = true;
                            } catch {
                                rolledBack = false;
                            }
                        } else {
                            rolledBack = false;
                        }
                    }
                    return {
                        ok: false,
                        conflict: false,
                        customWritten: false,
                        // 回滚成功 → 归属回到调用前状态（可回滚的失败）；
                        // 回滚失败或归属此前已存在 → 结果不确定（partial）。
                        envelopeWritten: rolledBack ? false : true,
                        reason: 'custom_source_write_failed',
                    };
                }
            } else {
                customWritten = true;
                customSyncPending.delete(directories.root);
            }
            return { ok: true, conflict: false, customWritten, envelopeWritten };
        } catch {
            // 异常可能发生在信封写入之后：按当前已观察到的写入状态如实返回
            // （未知即可能 partial），绝不谎报完全未写。
            return { ok: false, conflict: false, customWritten, envelopeWritten };
        }
    }

    // W10：无信封时判断 Custom 命名空间是否仍有条目。返回 {known,present}；
    // known=false（读失败/管理器不可用）时调用方不得声称已清。
    async function hasCustomSourceEntries(directories) {
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) {
            return { known: false, present: false };
        }
        try {
            const manager = new Manager(directories);
            if (typeof manager.getAllSecrets !== 'function') {
                return { known: false, present: false };
            }
            const secrets = manager.getAllSecrets();
            if (!secrets || typeof secrets !== 'object') {
                return { known: false, present: false };
            }
            const entries = secrets[CUSTOM_SOURCE_NAMESPACE];
            if (entries === undefined || entries === null) return { known: true, present: false };
            if (Array.isArray(entries)) return { known: true, present: entries.length > 0 };
            if (typeof entries === 'string') return { known: true, present: entries.length > 0 };
            return { known: false, present: false };
        } catch {
            return { known: false, present: false };
        }
    }

    // 单独停用 Custom 源（logout / 查询面 401 用 clearBinding；本方法留给
    // 需要按 key 归属清理的路径）。必须传插件写入的 key；不整命名空间清空。
    async function clearCustomSourceKeyPublic(directories, key) {
        return clearCustomSourceKey(directories, key);
    }

    // H3/W3：Custom 同步自愈。refreshKey 只在“信封已刷新、Custom 活动值仍是
    // 插件旧 key、同步写新 key 失败”时置 pending；但该标记是内存态，ST 重启
    // 后丢失。因此本方法不依赖标记：每次 /status 探活都按归属核对一次——
    // - 信封不可用/已无 Custom 值/用户改回自值/活动值已是信封 key → 无需修复；
    // - 活动值属于插件自有（custom_keys ∪ 当前 key）且不等于信封 key →
    //   重试写信封 key（重启后也能发现刷新中断留下的旧值）。
    // 不猜归属、不动用户自有值。返回 {pending, synced}（诊断/测试用）。
    async function retryCustomSync(directories) {
        if (!validDirectories(directories)) return { pending: false, synced: false };
        const root = directories.root;
        const Manager = await loadSecretManager();
        if (!Manager) return { pending: true, synced: false };
        try {
            const manager = new Manager(directories);
            if (typeof manager.readSecret !== 'function'
                || typeof manager.writeSecret !== 'function') {
                return { pending: true, synced: false };
            }
            const record = parseBindingRecord(await manager.readSecret(BINDING_NAMESPACE));
            if (!record) {
                // 信封已清/损坏：没有可同步的目标，待修复标记失效。
                customSyncPending.delete(root);
                return { pending: false, synced: false };
            }
            if (record.relayOwnership !== null) {
                // relay 模式下绝不把网关 key 写进 Custom。若发现意外残留的
                // 插件网关 key 条目，按归属清理并读回；失败保留待修复。
                const cleaned = await clearCustomSourceEntries(manager, gatewayKeyValues(record), []);
                if (!cleaned.ok || !cleaned.cleared) {
                    customSyncPending.set(root, true);
                    return { pending: true, synced: false };
                }
                customSyncPending.delete(root);
                return { pending: false, synced: false };
            }
            const settings = await settingsStateReader(directories);
            if (settings.readable !== true || settings.customUrl !== GATEWAY_CUSTOM_URL) {
                // settings 不可读或不在 chat 网关模式：绝不写网关 key。
                return { pending: true, synced: false };
            }
            const active = await manager.readSecret(CUSTOM_SOURCE_NAMESPACE);
            const activeEmpty = active === null || active === undefined || active === '';
            if (!activeEmpty) {
                const pluginOwned = record.customKeys.includes(active) || active === record.key;
                if (!pluginOwned) {
                    // 用户改回自有值：不再有插件待同步项。
                    customSyncPending.delete(root);
                    return { pending: false, synced: false };
                }
                if (active === record.key) {
                    customSyncPending.delete(root);
                    return { pending: false, synced: true };
                }
            }
            // active 为空或仍是插件旧值：写入当前信封 key 并读回确认。
            const id = await manager.writeSecret(
                CUSTOM_SOURCE_NAMESPACE, record.key, CUSTOM_SOURCE_LABEL,
            );
            if (id !== undefined && id !== null) {
                customSourceWriteIds.set(root, id);
            } else {
                customSourceWriteIds.delete(root);
            }
            const verified = await manager.readSecret(CUSTOM_SOURCE_NAMESPACE);
            if (verified !== record.key) {
                customSyncPending.set(root, true);
                return { pending: true, synced: false };
            }
            customSyncPending.delete(root);
            return { pending: false, synced: true };
        } catch {
            return { pending: true, synced: false };
        }
    }

    // ===== 三协议发送：relay 归属、凭据同步与清理协议 =====

    function envelopeWithRelayOwnership(current, relayOwnership, attemptId, releasedAttemptId) {
        let releasedAttempts = current.releasedAttempts;
        if (typeof releasedAttemptId === 'string' && !releasedAttempts.includes(releasedAttemptId)) {
            releasedAttempts = releasedAttempts.concat([releasedAttemptId]);
        }
        return serializeBindingRecord({
            loginCredential: current.loginCredential,
            key: current.key,
            username: current.username,
            customKeys: current.customKeys,
            authGeneration: current.authGeneration,
            attemptId: attemptId === undefined ? current.attemptId : attemptId,
            releasedAttempts,
            relayOwnership,
        });
    }

    // 持久化已取消 attempt 墓碑：清理/轮换等所有重写信封的路径都必须保留该
    // 字段，进程重启后仍能拒绝迟到的 /apply-model 与 /relay-sync。
    async function recordReleasedAttempt(directories, attemptId) {
        if (!isValidAttemptId(attemptId)) {
            return { ok: false, reason: 'invalid_attempt' };
        }
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) {
            return { ok: false, reason: 'store_unavailable' };
        }
        try {
            const manager = new Manager(directories);
            if (typeof manager.readSecret !== 'function'
                || typeof manager.writeSecret !== 'function') {
                return { ok: false, reason: 'store_unavailable' };
            }
            const current = parseBindingRecord(await manager.readSecret(BINDING_NAMESPACE));
            if (!current) return { ok: true, persisted: false };
            if (current.releasedAttempts.includes(attemptId)) {
                return { ok: true, persisted: true };
            }
            const serialized = serializeBindingRecord({
                loginCredential: current.loginCredential,
                key: current.key,
                username: current.username,
                customKeys: current.customKeys,
                authGeneration: current.authGeneration,
                attemptId: current.attemptId,
                releasedAttempts: current.releasedAttempts.concat([attemptId]),
                relayOwnership: current.relayOwnership,
            });
            if (!serialized) return { ok: false, reason: 'serialize_failed' };
            await manager.writeSecret(BINDING_NAMESPACE, serialized, SECRET_LABEL);
            const after = parseBindingRecord(await manager.readSecret(BINDING_NAMESPACE));
            if (!after || !after.releasedAttempts.includes(attemptId)) {
                return { ok: false, reason: 'readback_failed' };
            }
            return { ok: true, persisted: true };
        } catch {
            return { ok: false, reason: 'store_failed' };
        }
    }

    async function prepareRelayOwnership(directories, options) {
        const opts = options || {};
        const face = opts.face;
        const targetBaseUrl = opts.targetBaseUrl;
        const expected = typeof opts.expectedLoginCredential === 'string'
            ? opts.expectedLoginCredential
            : null;
        if (opts.attemptId !== undefined && opts.attemptId !== ''
            && !isValidAttemptId(opts.attemptId)) {
            return { ok: false, reason: 'invalid_attempt' };
        }
        if (!isRelayFace(face) || baseUrlForFace(face) !== targetBaseUrl) {
            return { ok: false, reason: 'invalid_face' };
        }
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) {
            return { ok: false, reason: 'store_unavailable' };
        }
        try {
            const manager = new Manager(directories);
            if (typeof manager.readSecret !== 'function'
                || typeof manager.writeSecret !== 'function') {
                return { ok: false, reason: 'store_unavailable' };
            }
            const current = parseBindingRecord(await manager.readSecret(BINDING_NAMESPACE));
            if (!current) return { ok: false, reason: 'not_connected' };
            if (expected !== null && current.loginCredential !== expected) {
                return { ok: false, reason: 'conflict' };
            }
            const existing = current.relayOwnership;
            if (existing && existing.pending) {
                return { ok: false, reason: 'pending_exists' };
            }
            const nextOwnership = {
                baseUrl: existing ? existing.baseUrl : null,
                face: existing ? existing.face : null,
                active: existing ? existing.active : null,
                pending: {
                    targetBaseUrl,
                    face,
                    newFingerprint: null,
                },
                history: existing ? existing.history.slice() : [],
            };
            const desiredAttemptId = opts.attemptId === undefined
                ? current.attemptId
                : opts.attemptId;
            const serialized = envelopeWithRelayOwnership(current, nextOwnership, desiredAttemptId);
            if (!serialized) return { ok: false, reason: 'serialize_failed', partial: false };
            let writeAttempted = false;
            try {
                writeAttempted = true;
                await manager.writeSecret(BINDING_NAMESPACE, serialized, SECRET_LABEL);
                const after = parseBindingRecord(await manager.readSecret(BINDING_NAMESPACE));
                if (!after || !after.relayOwnership || !after.relayOwnership.pending
                    || after.relayOwnership.pending.targetBaseUrl !== targetBaseUrl
                    || after.relayOwnership.pending.face !== face
                    || (after.attemptId || '') !== (desiredAttemptId || '')) {
                    return { ok: false, reason: 'readback_failed', partial: true };
                }
                return { ok: true, ownership: after.relayOwnership };
            } catch {
                return { ok: false, reason: 'store_failed', partial: writeAttempted };
            }
        } catch {
            return { ok: false, reason: 'store_failed', partial: false };
        }
    }

    async function writeRelayCredential(directories, options) {
        const opts = options || {};
        const rawCredential = opts.rawCredential;
        const face = opts.face;
        const targetBaseUrl = opts.targetBaseUrl;
        const expected = typeof opts.expectedLoginCredential === 'string'
            ? opts.expectedLoginCredential
            : null;
        if (opts.attemptId !== undefined && opts.attemptId !== ''
            && !isValidAttemptId(opts.attemptId)) {
            return { ok: false, reason: 'invalid_attempt', partial: false };
        }
        if (!isValidRelayCredential(rawCredential)) {
            return { ok: false, reason: 'invalid_credential', partial: false };
        }
        if (!isRelayFace(face) || baseUrlForFace(face) !== targetBaseUrl) {
            return { ok: false, reason: 'invalid_face', partial: false };
        }
        const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : null;
        const stopped = () => {
            if (!shouldStop) return false;
            try { return shouldStop() === true; } catch { return false; }
        };
        const stopResult = (partial) => ({ ok: false, reason: 'stopped', partial: partial === true });
        if (stopped()) return stopResult(false);
        const Manager = await loadSecretManager();
        if (stopped()) return stopResult(false);
        if (!Manager || !validDirectories(directories)) {
            return { ok: false, reason: 'store_unavailable', partial: false };
        }
        let writeAttempted = false;
        try {
            const manager = new Manager(directories);
            if (typeof manager.readSecret !== 'function'
                || typeof manager.writeSecret !== 'function') {
                return { ok: false, reason: 'store_unavailable', partial: false };
            }
            if (stopped()) return stopResult(false);
            const current = parseBindingRecord(await manager.readSecret(BINDING_NAMESPACE));
            if (!current) return { ok: false, reason: 'not_connected', partial: false };
            if (expected !== null && current.loginCredential !== expected) {
                return { ok: false, reason: 'conflict', partial: false };
            }
            const existing = current.relayOwnership;
            const desiredAttemptId = opts.attemptId === undefined
                ? current.attemptId
                : opts.attemptId;
            const pending = existing && existing.pending ? existing.pending : null;
            const matchingPending = pending !== null
                && pending.targetBaseUrl === targetBaseUrl && pending.face === face;
            const matchingActive = existing && existing.active
                && existing.baseUrl === targetBaseUrl && existing.face === face;
            if (opts.requirePending === true) {
                if (!matchingPending) return { ok: false, reason: 'no_pending', partial: false };
            } else if (!matchingPending && !matchingActive) {
                return { ok: false, reason: 'ownership_mismatch', partial: false };
            }
            // 任何写入（包括 pending.new_fingerprint）前确认 Custom 命名空间为空
            // 或全部为当前绑定的插件自有条目；/relay-sync 写凭据共用此闸。
            const preEntries = await readCustomEntries(manager);
            if (!preEntries.ok) return { ok: false, reason: 'read_failed', partial: false };
            const ownedValues = gatewayKeyValues(current);
            const ownedFps = relayFingerprints(current);
            const allOwned = preEntries.entries.every(
                (entry) => isOwnedCustomValue(entry.value, ownedValues, ownedFps),
            );
            if (!allOwned) return { ok: false, reason: 'nonplugin_entry', partial: false };
            if (stopped()) return stopResult(false);
            const newFingerprint = sha256Hex(rawCredential);
            // 重试轮换时，上一轮可能已把旧 relay credential 写进 api_key_custom
            // 并把其指纹记在 pending.new_fingerprint。覆盖 pending 前必须把旧指纹
            // 保留进 history：否则在这之后崩溃会丢失旧条目归属，启动清理会把它
            // 当成非插件条目保留，永远无法满足只剩当前凭据的后置条件。
            const pendingHistory = [];
            const previousPendingFp = pending ? pending.newFingerprint : null;
            if (isFingerprint(previousPendingFp) && previousPendingFp !== newFingerprint) {
                pendingHistory.push(previousPendingFp);
            }
            for (const fp of existing ? existing.history : []) {
                if (isFingerprint(fp) && fp !== newFingerprint
                    && !pendingHistory.includes(fp)) {
                    pendingHistory.push(fp);
                }
            }
            // history 有上限：截断前必须先删掉被淘汰指纹仍留在 api_key_custom
            // 的旧凭据并读回确认，否则所有权一丢就再也无法识别/清理它，之后
            // 会被当成非插件条目永久保留（或阻塞后续轮换）。清不掉则保留原
            // 归属、不覆盖 pending，供下次重试继续清理。
            const boundedHistory = pendingHistory.slice(0, MAX_RELAY_HISTORY);
            const droppedHistory = pendingHistory.slice(MAX_RELAY_HISTORY)
                .filter((fp) => isFingerprint(fp)
                    && fp !== (existing && existing.active));
            if (droppedHistory.length > 0) {
                let droppedCleanup = null;
                try {
                    droppedCleanup = await clearCustomSourceEntries(manager, [], droppedHistory);
                } catch {
                    droppedCleanup = null;
                }
                if (stopped()) return stopResult(false);
                if (!droppedCleanup || droppedCleanup.ok !== true || droppedCleanup.cleared !== true) {
                    return { ok: false, reason: 'cleanup_failed', partial: false };
                }
            }
            if (stopped()) return stopResult(false);
            const beforeWrite = {
                baseUrl: existing ? existing.baseUrl : null,
                face: existing ? existing.face : null,
                active: existing ? existing.active : null,
                pending: {
                    targetBaseUrl,
                    face,
                    newFingerprint,
                },
                history: boundedHistory,
            };
            const pendingSerialized = envelopeWithRelayOwnership(current, beforeWrite, desiredAttemptId);
            if (!pendingSerialized) {
                return { ok: false, reason: 'serialize_failed', partial: false };
            }
            if (stopped()) return stopResult(false);
            writeAttempted = true;
            await manager.writeSecret(BINDING_NAMESPACE, pendingSerialized, SECRET_LABEL);
            if (stopped()) return stopResult(false);
            // 写 relay credential 到 api_key_custom（ST writeSecret 追加并停用旧条目）。
            try {
                await manager.writeSecret(CUSTOM_SOURCE_NAMESPACE, rawCredential, CUSTOM_SOURCE_LABEL);
            } catch {
                return { ok: false, reason: 'secret_write_failed', partial: true };
            }
            if (stopped()) return stopResult(true);
            let entries = await readCustomEntries(manager);
            const activeOk = entries.ok && entries.entries.some(
                (entry) => entry.active && entry.value === rawCredential,
            );
            if (!activeOk) {
                return { ok: false, reason: 'secret_readback_failed', partial: true };
            }
            if (stopped()) return stopResult(true);
            // 删除除当前 raw credential 外所有插件自有条目（网关 key 与旧 relay）。
            const fingerprintsToClear = relayFingerprints(current)
                .filter((fp) => fp !== newFingerprint);
            const cleared = await clearCustomSourceEntries(
                manager, gatewayKeyValues(current), fingerprintsToClear,
            );
            if (stopped()) return stopResult(true);
            if (!cleared.ok || !cleared.cleared) {
                return { ok: false, reason: 'cleanup_failed', partial: true };
            }
            if (stopped()) return stopResult(true);
            entries = await readCustomEntries(manager);
            if (!entries.ok) {
                return { ok: false, reason: 'readback_failed', partial: true };
            }
            const onlyCurrent = entries.entries.length === 1
                && entries.entries[0].active === true
                && entries.entries[0].value === rawCredential;
            if (!onlyCurrent) {
                return { ok: false, reason: 'nonplugin_or_residual_entry', partial: true };
            }
            const history = [];
            for (const fp of [
                existing && existing.active,
                existing && existing.pending ? existing.pending.newFingerprint : null,
                ...(existing ? existing.history : []),
            ]) {
                if (isFingerprint(fp) && fp !== newFingerprint && !history.includes(fp)) {
                    history.push(fp);
                }
            }
            const finalOwnership = {
                baseUrl: targetBaseUrl,
                face,
                active: newFingerprint,
                pending: null,
                history: history.slice(0, MAX_RELAY_HISTORY),
            };
            const finalSerialized = envelopeWithRelayOwnership(current, finalOwnership, desiredAttemptId);
            if (!finalSerialized) {
                return { ok: false, reason: 'serialize_failed', partial: true };
            }
            if (stopped()) return stopResult(true);
            await manager.writeSecret(BINDING_NAMESPACE, finalSerialized, SECRET_LABEL);
            if (stopped()) return stopResult(true);
            const after = parseBindingRecord(await manager.readSecret(BINDING_NAMESPACE));
            if (!after || !after.relayOwnership
                || after.relayOwnership.active !== newFingerprint
                || after.relayOwnership.pending !== null
                || after.relayOwnership.baseUrl !== targetBaseUrl
                || after.relayOwnership.face !== face
                || (after.attemptId || '') !== (desiredAttemptId || '')) {
                return { ok: false, reason: 'readback_failed', partial: true };
            }
            customSyncPending.delete(directories.root);
            return { ok: true, record: after, ownership: after.relayOwnership };
        } catch {
            return { ok: false, reason: 'store_failed', partial: writeAttempted };
        }
    }

    async function classifyCustomPreState(directories, record) {
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) {
            return { ok: false, reason: 'store_unavailable' };
        }
        try {
            const manager = new Manager(directories);
            const current = await readCustomEntries(manager);
            if (!current.ok) return { ok: false, reason: 'read_failed' };
            if (current.entries.length === 0) return { ok: true, state: 'empty' };
            if (!record) return { ok: true, state: 'nonplugin' };
            const values = gatewayKeyValues(record);
            const fps = relayFingerprints(record);
            const allOwned = current.entries.every(
                (entry) => isOwnedCustomValue(entry.value, values, fps),
            );
            return { ok: true, state: allOwned ? 'plugin' : 'nonplugin' };
        } catch {
            return { ok: false, reason: 'read_failed' };
        }
    }

    // 清理一个绑定的全部插件自有 Custom 条目（网关 key 值与 relay 指纹），
    // 仅当 settings 可读且 URL 精确匹配插件 relay 目标时原子清 URL；清除
    // relay_ownership 前必须确认无插件条目残留。用户自有条目保留。
    async function cleanupPluginArtifacts(directories, record, options) {
        const opts = options || {};
        if (!record) return { ok: false, reason: 'no_record' };
        const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : null;
        const stopped = () => {
            if (!shouldStop) return false;
            try { return shouldStop() === true; } catch { return false; }
        };
        const Manager = await loadSecretManager();
        if (!Manager || !validDirectories(directories)) {
            return { ok: false, reason: 'store_unavailable' };
        }
        try {
            const manager = new Manager(directories);
            if (typeof manager.readSecret !== 'function'
                || typeof manager.writeSecret !== 'function') {
                return { ok: false, reason: 'store_unavailable' };
            }
            if (stopped()) return { ok: false, reason: 'stopped', ownershipCleared: false };
            // 固定 relay 基址是编译期常量：即使信封缺失/归属丢失，release/清理
            // 也要能清掉仍精确指向插件中继的 custom_url。
            const fixedTargets = Array.isArray(RELAY_BASE_URLS) ? RELAY_BASE_URLS : [];
            const targets = Array.from(new Set(
                fixedTargets.concat(relayOwnershipTargetUrls(record.relayOwnership)),
            ));
            let urlResult = { ok: true, changed: false, matched: false };
            let urlClearFailed = false;
            if (targets.length > 0 && opts.clearUrl !== false) {
                // settings 不可读/写失败不得跳过后续删除插件 secret；但 URL 仍可能
                // 指向插件 relay 时保留归属，供启动/重试继续处理。
                if (stopped()) {
                    return { ok: false, reason: 'stopped', url: urlResult, ownershipCleared: false };
                }
                try {
                    urlResult = await settingsUrlClearer(directories, targets);
                } catch {
                    urlResult = { ok: false, changed: false, matched: false, readable: false };
                }
                if (stopped()) {
                    return { ok: false, reason: 'stopped', url: urlResult, ownershipCleared: false };
                }
                if (urlClearUnresolved(urlResult)) urlClearFailed = true;
            }
            if (stopped()) {
                return { ok: false, reason: 'stopped', url: urlResult, ownershipCleared: false };
            }
            const values = gatewayKeyValues(record);
            const fps = relayFingerprints(record);
            const cleared = await clearCustomSourceEntries(manager, values, fps);
            if (stopped()) {
                return { ok: false, reason: 'stopped', url: urlResult, ownershipCleared: false };
            }
            if (!cleared.ok || !cleared.cleared) {
                return {
                    ok: false,
                    reason: 'cleanup_failed',
                    url: urlResult,
                    ownershipCleared: false,
                };
            }
            if (urlClearFailed) {
                return {
                    ok: false,
                    reason: 'url_clear_failed',
                    url: urlResult,
                    ownershipCleared: false,
                };
            }
            let ownershipCleared = false;
            if (record.relayOwnership) {
                if (opts.clearOwnership === false) {
                    ownershipCleared = false;
                } else {
                    const serialized = envelopeWithRelayOwnership(record, null);
                    if (!serialized) {
                        return { ok: false, reason: 'serialize_failed', url: urlResult, ownershipCleared };
                    }
                    if (stopped()) {
                        return { ok: false, reason: 'stopped', url: urlResult, ownershipCleared: false };
                    }
                    await manager.writeSecret(BINDING_NAMESPACE, serialized, SECRET_LABEL);
                    const after = parseBindingRecord(await manager.readSecret(BINDING_NAMESPACE));
                    if (!after || after.relayOwnership !== null) {
                        return { ok: false, reason: 'readback_failed', url: urlResult, ownershipCleared };
                    }
                    ownershipCleared = true;
                }
            }
            customSyncPending.delete(directories.root);
            return {
                ok: true,
                url: urlResult,
                ownershipCleared,
            };
        } catch {
            return { ok: false, reason: 'store_failed' };
        }
    }

    // release-custom-key：读取状态 → 清理 URL（精确匹配）与全部插件自有条目
    // → 确认后清 relay_ownership。无信封时仍尝试清精确匹配的固定 relay URL，
    // 并沿用旧规则探测 Custom 命名空间。
    async function releasePluginArtifacts(directories) {
        const state = await readBindingState(directories);
        if (state.status === 'error' || state.status === 'invalid') {
            return { status: 'read_failed' };
        }
        if (state.status === 'empty') {
            const fixedTargets = Array.isArray(RELAY_BASE_URLS) ? RELAY_BASE_URLS : [];
            let urlResult = { ok: true, matched: false };
            if (fixedTargets.length > 0) {
                try {
                    urlResult = await settingsUrlClearer(directories, fixedTargets);
                } catch {
                    urlResult = { ok: false, matched: true };
                }
            }
            const probe = await hasCustomSourceEntries(directories);
            if (!probe || probe.known !== true || probe.present === true) {
                return { status: 'read_failed' };
            }
            if (urlClearUnresolved(urlResult)) {
                return { status: 'failed' };
            }
            return { status: 'cleared', cleared: true, url: urlResult };
        }
        const result = await cleanupPluginArtifacts(directories, state.record, {
            clearUrl: true,
            clearOwnership: true,
        });
        if (!result.ok) return { status: 'failed' };
        return { status: 'cleared', cleared: true, url: result.url || null };
    }

    // 清理仅 prepare 留下、尚无凭据写入的 stale pending（保留 active 归属）。
    // releasedAttemptId 可选：仅在确认清掉 pending 的同一次信封写入里追加墓碑，
    // 避免取消失败/无 pending 时先把当前 active 接入永久标成已释放。
    async function clearRelayPendingOwnership(directories, expectedLoginCredential, releasedAttemptId, options) {
        const opts = options || {};
        const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : null;
        const stopped = () => {
            if (!shouldStop) return false;
            try { return shouldStop() === true; } catch { return false; }
        };
        if (releasedAttemptId !== undefined && releasedAttemptId !== null
            && !isValidAttemptId(releasedAttemptId)) {
            return { ok: false, reason: 'invalid_attempt' };
        }
        if (stopped()) return { ok: false, reason: 'stopped' };
        const Manager = await loadSecretManager();
        if (stopped()) return { ok: false, reason: 'stopped' };
        if (!Manager || !validDirectories(directories)) {
            return { ok: false, reason: 'store_unavailable' };
        }
        try {
            const manager = new Manager(directories);
            if (typeof manager.readSecret !== 'function'
                || typeof manager.writeSecret !== 'function') {
                return { ok: false, reason: 'store_unavailable' };
            }
            if (stopped()) return { ok: false, reason: 'stopped' };
            const current = parseBindingRecord(await manager.readSecret(BINDING_NAMESPACE));
            if (stopped()) return { ok: false, reason: 'stopped' };
            if (!current) return { ok: false, reason: 'not_connected' };
            if (typeof expectedLoginCredential === 'string'
                && current.loginCredential !== expectedLoginCredential) {
                return { ok: false, reason: 'conflict' };
            }
            if (!current.relayOwnership || !current.relayOwnership.pending) {
                return { ok: true, cleared: false };
            }
            // 锁内/落盘前复核：另一进程可能已在 pending 上持久化 new_fingerprint
            // 并写入 relay credential；此时清 pending 会让残留 secret 失去归属。
            if (current.relayOwnership.pending.newFingerprint !== null) {
                return { ok: false, reason: 'pending_has_credential' };
            }
            const existing = current.relayOwnership;
            const nextOwnership = existing.active
                ? {
                    baseUrl: existing.baseUrl,
                    face: existing.face,
                    active: existing.active,
                    pending: null,
                    history: existing.history.slice(),
                }
                : null;
            // 取消 pending 即作废该次接入：换成新的服务端令牌，避免旧 attempt
            // 之后（尤其服务重启后）误清仍保留的 active 凭据。携带的 attempt
            // 墓碑与 pending 清理原子落盘，清理失败时不会留下“已释放”状态。
            const nextAttemptId = crypto.randomBytes(16).toString('base64url');
            const serialized = envelopeWithRelayOwnership(
                current, nextOwnership, nextAttemptId, releasedAttemptId,
            );
            if (!serialized) return { ok: false, reason: 'serialize_failed' };
            if (stopped()) return { ok: false, reason: 'stopped' };
            await manager.writeSecret(BINDING_NAMESPACE, serialized, SECRET_LABEL);
            if (stopped()) return { ok: false, reason: 'stopped' };
            const after = parseBindingRecord(await manager.readSecret(BINDING_NAMESPACE));
            if (!after || after.attemptId !== nextAttemptId
                || (nextOwnership === null
                    ? after.relayOwnership !== null
                    : (!after.relayOwnership || after.relayOwnership.pending !== null))
                || (typeof releasedAttemptId === 'string'
                    && !after.releasedAttempts.includes(releasedAttemptId))) {
                return { ok: false, reason: 'readback_failed' };
            }
            return { ok: true, cleared: true };
        } catch {
            return { ok: false, reason: 'store_failed' };
        }
    }

    // /relay-sync 幂等判定：api_key_custom 只含一条 active 条目且其指纹等于
    // 指定值；不返回原文给调用方。
    async function inspectRelayActive(directories, fingerprint) {
        if (!validDirectories(directories) || !isFingerprint(fingerprint)) {
            return { ok: false, consistent: false };
        }
        const Manager = await loadSecretManager();
        if (!Manager) return { ok: false, consistent: false };
        try {
            const manager = new Manager(directories);
            const current = await readCustomEntries(manager);
            if (!current.ok) return { ok: false, consistent: false };
            const consistent = current.entries.length === 1
                && current.entries[0].active === true
                && sha256Hex(current.entries[0].value) === fingerprint;
            return { ok: true, consistent };
        } catch {
            return { ok: false, consistent: false };
        }
    }

    return {
        readBinding,
        readBindingState,
        writeBinding,
        clearBinding,
        refreshKey,
        writeCustomSourceKey,
        clearCustomSourceKey: clearCustomSourceKeyPublic,
        hasCustomSourceEntries,
        readCustomUrl,
        retryCustomSync,
        backfillAuthGeneration,
        readSettingsState: settingsStateReader,
        clearRelayCustomUrl: settingsUrlClearer,
        prepareRelayOwnership,
        writeRelayCredential,
        classifyCustomPreState,
        cleanupPluginArtifacts,
        releasePluginArtifacts,
        clearRelayPendingOwnership,
        recordReleasedAttempt,
        inspectRelayActive,
        sha256Hex,
    };
}

module.exports = { createSecretBindingAdapter };
