'use strict';

// 启动归属清理（设计稿 §4.2/§4.3，经审阅修订）：插件 init(router) 在 ST
// 开始监听前调用；逐用户按精确归属处理，不使用 req.user，也不自行猜路径。
// 启动阶段只做清理与归属撤销，不签发 relay credential、不激活内存映射；
// relay credential 唯一签发路径是受保护的 POST /relay-sync。
// 所有异常在内部吞掉并 fail-closed（撤销映射、可读且匹配时清 URL、清理插件
// 条目），绝不抛出到 init 影响 chat 直连与插件路由挂载。

const {
    relayTargetUrls,
    GATEWAY_CUSTOM_BASE_URL,
} = require('./relay-config');
const { urlClearUnresolved } = require('./settings-store');

function validDirs(directories) {
    return directories && typeof directories === 'object'
        && typeof directories.root === 'string' && directories.root.length > 0;
}

function currentAttemptReleased(record) {
    if (!record || typeof record.attemptId !== 'string' || record.attemptId === '') return false;
    return Array.isArray(record.releasedAttempts) && record.releasedAttempts.includes(record.attemptId);
}

async function runStartupRelayReconcile(options) {
    const opts = options || {};
    const adapter = opts.adapter;
    const runtime = opts.runtime;
    const listUserDirectories = opts.listUserDirectories;
    const summary = { users: 0, rotated: 0, cleaned: 0, skipped: 0, failed: 0 };
    if (!adapter || !runtime || typeof listUserDirectories !== 'function') {
        return { ...summary, skipped: true };
    }
    let directoriesList;
    try {
        directoriesList = await listUserDirectories();
    } catch {
        return { ...summary, skipped: true };
    }
    if (!Array.isArray(directoriesList)) return { ...summary, skipped: true };
    const perRootReady = opts.perRootReady instanceof Map ? opts.perRootReady : null;
    const isStopped = typeof opts.isStopped === 'function' ? opts.isStopped : null;
    const externalSignal = opts.signal && typeof opts.signal.aborted === 'boolean'
        ? opts.signal
        : null;
    const stopped = () => {
        if (externalSignal && externalSignal.aborted) return true;
        if (!isStopped) return false;
        try { return isStopped() === true; } catch { return false; }
    };
    if (stopped()) return { ...summary, skipped: true };
    const rootResolvers = new Map();
    if (perRootReady) {
        for (const directories of directoriesList) {
            if (!validDirs(directories)) continue;
            const root = directories.root;
            if (perRootReady.has(root) || rootResolvers.has(root)) continue;
            let resolveReady;
            const promise = new Promise((resolve) => { resolveReady = resolve; });
            perRootReady.set(root, { promise });
            rootResolvers.set(root, resolveReady);
        }
    }

    async function latestRecord(directories, fallback) {
        try {
            const state = await adapter.readBindingState(directories);
            if (state && state.status === 'ok' && state.record) {
                return { record: state.record, fresh: true };
            }
        } catch { /* ignore */ }
        return { record: fallback, fresh: false };
    }

    // 启动清理：撤销映射，仅当 settings 可读且 URL 精确等于记录目标时清
    // URL，按归属删除插件自有 secret；URL/归属未确认时保留 relay_ownership
    // 供下次启动重试。不写 relay credential、不激活映射。
    async function cleanupUser(directories, record, settings) {
        if (stopped()) {
            summary.failed += 1;
            return;
        }
        try { runtime.revokeRoot(directories.root); } catch { /* ignore */ }
        const lookup = await latestRecord(directories, record);
        if (stopped()) {
            summary.failed += 1;
            return;
        }
        const latest = lookup.record;
        // 重读失败时不能拿旧记录当最新归属：部分写入可能已把新指纹写进信封/
        // Custom，按旧记录清掉 relay_ownership 会让新凭据失去归属。保留归属
        // 供下次启动按持久化信封清理，本轮只清已知插件条目且不宣称已清理。
        const recordUnresolved = lookup.fresh !== true;
        const settingsReadable = !!(settings && settings.readable === true);
        const customUrl = settingsReadable ? settings.customUrl : null;
        const targets = relayTargetUrls(latest && latest.relayOwnership);
        let urlUnresolved = recordUnresolved;
        if (targets.length > 0) {
            if (settingsReadable !== true) {
                // settings 不可读时无法确认 URL 是否仍指向插件 relay：按未清处理，
                // 保留归属供下次启动/重试。
                urlUnresolved = true;
            } else if (targets.includes(customUrl)) {
                if (stopped()) {
                    summary.failed += 1;
                    return;
                }
                try {
                    const urlResult = await adapter.clearRelayCustomUrl(directories, targets);
                    if (stopped()) {
                        summary.failed += 1;
                        return;
                    }
                    if (urlClearUnresolved(urlResult)) urlUnresolved = true;
                } catch { /* settings write failure must not skip secret cleanup */ urlUnresolved = true; }
                if (stopped()) {
                    summary.failed += 1;
                    return;
                }
            }
        }
        let cleanedOk = false;
        if (latest && (latest.relayOwnership || currentAttemptReleased(latest))) {
            if (stopped()) {
                summary.failed += 1;
                return;
            }
            try {
                // URL 仍精确指向插件 relay、清理失败或 settings 不可读时保留归属
                // 供下次重试；否则清掉 relay_ownership 后启动流程将失去重试依据。
                // 已释放 attempt 即使没有 relay_ownership（chat 接入）也要重试清理
                // 残留的插件网关 key，避免它被 ST 发往之后配置的第三方 URL。
                const cleaned = await adapter.cleanupPluginArtifacts(directories, latest, {
                    clearUrl: false,
                    clearOwnership: !urlUnresolved,
                    shouldStop: stopped,
                });
                if (stopped()) {
                    summary.failed += 1;
                    return;
                }
                cleanedOk = !urlUnresolved && cleaned && cleaned.ok === true;
            } catch { /* leave ownership for retry */ }
        } else if (!urlUnresolved) {
            cleanedOk = true;
        }
        if (urlUnresolved || !cleanedOk) {
            summary.failed += 1;
            return;
        }
        summary.cleaned += 1;
    }

    async function cleanupOne(directories) {
        if (!validDirs(directories)) return;
        summary.users += 1;
        try {
            if (stopped()) return;
            const state = await adapter.readBindingState(directories);
            if (stopped()) return;
            if (!state || state.status !== 'ok' || !state.record) return;
            const record = state.record;
            const released = currentAttemptReleased(record);
            if (!record.relayOwnership && !released) return;
            const settings = await adapter.readSettingsState(directories);
            if (stopped()) return;
            const settingsReadable = settings && settings.readable === true;
            const customUrl = settingsReadable ? settings.customUrl : null;
            if (released) {
                await cleanupUser(directories, record, settings);
                return;
            }
            const ownership = record.relayOwnership;
            const matchesActive = !!(ownership.active && ownership.baseUrl
                && customUrl === ownership.baseUrl);
            const matchesPending = !!(ownership.pending
                && customUrl === ownership.pending.targetBaseUrl);
            // 仅 prepare 未持久化（pending 无 new_fingerprint、无 active 归属且
            // URL 不匹配）且 settings 仍精确处于 chat 网关模式：只清 stale
            // pending，保留 chat 网关 key 与 URL，避免重启把 chat 接入一并清掉。
            const chatGatewaySafe = settingsReadable && customUrl === GATEWAY_CUSTOM_BASE_URL;
            if (chatGatewaySafe && ownership.pending && !ownership.pending.newFingerprint
                && !matchesPending && !matchesActive && !ownership.active) {
                let cleared;
                try {
                    cleared = await adapter.clearRelayPendingOwnership(
                        directories, record.loginCredential, undefined, { shouldStop: stopped },
                    );
                } catch {
                    cleared = { ok: false };
                }
                if (stopped()) return;
                if (cleared && cleared.ok === true && cleared.cleared === true) {
                    // pending 清理可能保留既有 active 归属（active+pending 过渡态）：
                    // 必须重读持久化信封，仍有 active 时继续按归属清理，不能把
                    // relay 凭据留在 Custom 源里。
                    const after = await latestRecord(directories, record);
                    if (stopped()) return;
                    if (after.fresh === true) {
                        if (!after.record || !after.record.relayOwnership) {
                            summary.skipped += 1;
                            return;
                        }
                        await cleanupUser(directories, after.record, settings);
                        return;
                    }
                    await cleanupUser(directories, record, settings);
                    return;
                }
                if (cleared && cleared.ok === true && cleared.cleared === false) {
                    // pending 已不存在：重读确认是否仍有归属需要清理。
                    const after = await latestRecord(directories, record);
                    if (stopped()) return;
                    if (after.fresh === true
                        && (!after.record || !after.record.relayOwnership)) {
                        summary.skipped += 1;
                        return;
                    }
                    await cleanupUser(
                        directories,
                        after.fresh === true ? after.record : record,
                        settings,
                    );
                    return;
                }
                if (cleared && cleared.reason === 'pending_has_credential') {
                    // 清理期间 pending 已落盘新指纹：可能已有 relay 凭据，
                    // 按 fail-closed 全量清理插件产物。
                    await cleanupUser(directories, record, settings);
                    return;
                }
                // 其余清理失败没有证据表明存在 relay 凭据：保留 chat 网关
                // key、URL 与 pending 归属供下次启动重试，不升级为全量清理。
                summary.failed += 1;
                return;
            }
            await cleanupUser(directories, record, settings);
        } catch {
            summary.failed += 1;
            try { runtime.revokeRoot(directories.root); } catch { /* ignore */ }
        }
    }

    const STARTUP_CONCURRENCY = 4;
    let next = 0;
    async function worker() {
        while (next < directoriesList.length) {
            const directories = directoriesList[next];
            next += 1;
            try {
                await cleanupOne(directories);
            } finally {
                if (validDirs(directories)) {
                    const resolveReady = rootResolvers.get(directories.root);
                    if (typeof resolveReady === 'function') resolveReady();
                }
            }
        }
    }
    const workerCount = Math.min(STARTUP_CONCURRENCY, directoriesList.length);
    const workers = [];
    for (let i = 0; i < workerCount; i += 1) workers.push(worker());
    await Promise.all(workers);
    return summary;
}

module.exports = { runStartupRelayReconcile };
