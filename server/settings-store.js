'use strict';

// ST settings.json 的服务端只读/原子写辅助（仅用于读取 custom_url/模型配置，
// 以及清理精确匹配的插件 relay URL）。保留全部无关字段；写入为同目录临时文件
// + rename 的原子读-改-写；任何读/解析/写失败都 fail-closed，不猜测归属。

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function validRoot(directories) {
    return directories !== null && typeof directories === 'object'
        && typeof directories.root === 'string' && directories.root.length > 0;
}

function settingsFile(directories) {
    return path.join(directories.root, 'settings.json');
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 轻量 JSON 扫描器：只在原始文本上定位目标字符串值的字节区间，写入时只替换
// 该值（设为空串），避免 JSON.parse/stringify 对无关大整数/指数等造成精度或
// 格式损失。输入已由 JSON.parse 验证过，这里只需正确处理字符串转义与嵌套。
function skipJsonWs(raw, index) {
    let i = index;
    while (i < raw.length) {
        const ch = raw[i];
        if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') i += 1;
        else break;
    }
    return i;
}

function skipJsonString(raw, index) {
    if (raw[index] !== '"') return -1;
    let i = index + 1;
    while (i < raw.length) {
        const ch = raw[i];
        if (ch === '\\') {
            i += 2;
            continue;
        }
        if (ch === '"') return i + 1;
        i += 1;
    }
    return -1;
}

function skipJsonValue(raw, index) {
    const start = skipJsonWs(raw, index);
    if (start >= raw.length) return -1;
    const ch = raw[start];
    if (ch === '"') return skipJsonString(raw, start);
    if (ch === '{' || ch === '[') {
        const close = ch === '{' ? '}' : ']';
        let i = skipJsonWs(raw, start + 1);
        if (raw[i] === close) return i + 1;
        while (i < raw.length) {
            if (ch === '{') {
                if (raw[i] !== '"') return -1;
                const keyEnd = skipJsonString(raw, i);
                if (keyEnd < 0) return -1;
                i = skipJsonWs(raw, keyEnd);
                if (raw[i] !== ':') return -1;
                i = skipJsonWs(raw, i + 1);
            }
            i = skipJsonValue(raw, i);
            if (i < 0) return -1;
            i = skipJsonWs(raw, i);
            if (raw[i] === close) return i + 1;
            if (raw[i] !== ',') return -1;
            i = skipJsonWs(raw, i + 1);
        }
        return -1;
    }
    let i = start;
    while (i < raw.length) {
        const c = raw[i];
        if (c === ' ' || c === '\n' || c === '\r' || c === '\t'
            || c === ',' || c === ']' || c === '}') {
            break;
        }
        i += 1;
    }
    return i > start ? i : -1;
}

function scanJsonObject(raw, start) {
    const objectStart = skipJsonWs(raw, start);
    if (raw[objectStart] !== '{') return null;
    const props = new Map();
    let i = skipJsonWs(raw, objectStart + 1);
    if (raw[i] === '}') return { props, end: i + 1 };
    while (i < raw.length) {
        if (raw[i] !== '"') return null;
        const keyEnd = skipJsonString(raw, i);
        if (keyEnd < 0) return null;
        let key;
        try {
            key = JSON.parse(raw.slice(i, keyEnd));
        } catch {
            return null;
        }
        i = skipJsonWs(raw, keyEnd);
        if (raw[i] !== ':') return null;
        const valueStart = skipJsonWs(raw, i + 1);
        const valueEnd = skipJsonValue(raw, valueStart);
        if (valueEnd < 0) return null;
        props.set(key, { start: valueStart, end: valueEnd });
        i = skipJsonWs(raw, valueEnd);
        if (raw[i] === '}') return { props, end: i + 1 };
        if (raw[i] !== ',') return null;
        i = skipJsonWs(raw, i + 1);
    }
    return null;
}

function locateCustomUrlSpan(raw, parsed) {
    const topStart = skipJsonWs(raw, 0);
    if (raw[topStart] !== '{') return null;
    const top = scanJsonObject(raw, topStart);
    if (!top) return null;
    const oai = parsed.oai_settings;
    let holder = top;
    if (oai !== undefined && oai !== null && typeof oai === 'object') {
        if (Array.isArray(oai)) return null;
        const oaiSpan = top.props.get('oai_settings');
        if (!oaiSpan) return null;
        const nested = scanJsonObject(raw, oaiSpan.start);
        if (!nested) return null;
        holder = nested;
    }
    return holder.props.get('custom_url') || null;
}

// 契约：可解析且顶层为对象或数组都算可读；顶层 null/基本类型视为不可读。
function isReadableRoot(value) {
    return value !== null && typeof value === 'object';
}

function readFieldString(value) {
    return typeof value === 'string' ? value : '';
}

function isEmptySetting(value) {
    if (value === undefined || value === null || value === '') return true;
    if (Array.isArray(value)) return value.length === 0;
    if (isPlainObject(value)) return Object.keys(value).length === 0;
    return false;
}

function normalizePostProcessing(value) {
    if (value === undefined || value === null || value === '') return 'NONE';
    return typeof value === 'string' ? value : String(value);
}

// 读取 settings.json 的插件相关视图。
// 返回 { readable:false } 表示文件缺失/JSON 损坏/顶层不是对象，调用方按不可读
// fail-closed；可读时返回 customUrl/customModel 与自定义注入/后处理字段。
async function readSettingsState(directories) {
    if (!validRoot(directories)) return { readable: false };
    let parsed;
    try {
        const raw = await fs.readFile(settingsFile(directories), 'utf8');
        parsed = JSON.parse(raw);
    } catch {
        return { readable: false };
    }
    if (!isReadableRoot(parsed)) return { readable: false };
    const source = parsed.oai_settings !== undefined && parsed.oai_settings !== null
        && typeof parsed.oai_settings === 'object'
        ? parsed.oai_settings
        : parsed;
    const customIncludeBody = source.custom_include_body;
    const customExcludeBody = source.custom_exclude_body;
    const customIncludeHeaders = source.custom_include_headers;
    const postProcessing = source.custom_prompt_post_processing;
    return {
        readable: true,
        customUrl: readFieldString(source.custom_url),
        customModel: readFieldString(source.custom_model),
        customPromptPostProcessing: normalizePostProcessing(postProcessing),
        customIncludeBody,
        customExcludeBody,
        customIncludeHeaders,
        customInjectionEmpty: isEmptySetting(customIncludeBody)
            && isEmptySetting(customExcludeBody)
            && isEmptySetting(customIncludeHeaders),
        postProcessingNone: postProcessing === undefined || postProcessing === null
            || postProcessing === '' || postProcessing === 'NONE',
    };
}

// 仅当 settings 可读且 custom_url 字节等于 targets 之一时，原子把它清空
// （设为空串，保留其它设置与 JSON 结构）。返回 {ok, changed, matched, readable}；
// settings 不可读或 URL 不匹配时不写。
// 写入保留原文件权限，并在 rename 前复核文件内容未被 ST 并发保存改写；
// 冲突时重读重试（有界），避免旧快照覆盖无关设置。
async function clearCustomUrlIfMatch(directories, targets) {
    const targetSet = new Set(Array.isArray(targets) ? targets.filter((item) => typeof item === 'string' && item.length > 0) : []);
    if (!validRoot(directories) || targetSet.size === 0) {
        return { ok: true, changed: false, matched: false, readable: validRoot(directories) };
    }
    const file = settingsFile(directories);
    const MAX_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        let raw;
        let stat;
        let parsed;
        try {
            // 关键区全部使用同步文件 API：ST 的 /api/settings/save 在同一 Node
            // 进程内同步写 settings.json；同步读-改-写-rename 之间不让出事件循环，
            // 避免旧快照覆盖 ST 并发保存的无关设置。
            const fd = fsSync.openSync(file, 'r');
            try {
                stat = fsSync.fstatSync(fd);
                raw = fsSync.readFileSync(fd, 'utf8');
            } finally {
                fsSync.closeSync(fd);
            }
            parsed = JSON.parse(raw);
        } catch {
            return { ok: false, changed: false, matched: false, readable: false };
        }
        if (!isReadableRoot(parsed)) {
            return { ok: false, changed: false, matched: false, readable: false };
        }
        let holder;
        if (parsed.oai_settings !== undefined && parsed.oai_settings !== null
            && typeof parsed.oai_settings === 'object') {
            holder = parsed.oai_settings;
        } else {
            holder = parsed;
        }
        if (!isPlainObject(holder) && !Array.isArray(holder)) {
            return { ok: true, changed: false, matched: false, readable: true };
        }
        if (typeof holder.custom_url !== 'string' || !targetSet.has(holder.custom_url)) {
            return { ok: true, changed: false, matched: false, readable: true };
        }
        const urlSpan = locateCustomUrlSpan(raw, parsed);
        if (!urlSpan) {
            return { ok: false, changed: false, matched: true, readable: true };
        }
        const updatedRaw = raw.slice(0, urlSpan.start) + '""' + raw.slice(urlSpan.end);
        let verified;
        try {
            verified = JSON.parse(updatedRaw);
        } catch {
            return { ok: false, changed: false, matched: true, readable: true };
        }
        const verifiedHolder = verified.oai_settings !== undefined && verified.oai_settings !== null
            && typeof verified.oai_settings === 'object'
            ? verified.oai_settings
            : verified;
        if (!isPlainObject(verifiedHolder) || verifiedHolder.custom_url !== '') {
            return { ok: false, changed: false, matched: true, readable: true };
        }
        const tempFile = path.join(
            directories.root,
            `.settings.apercus-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`,
        );
        const mode = stat.mode & 0o7777;
        let outFd = null;
        try {
            outFd = fsSync.openSync(tempFile, 'wx', mode);
            fsSync.writeFileSync(outFd, updatedRaw, 'utf8');
            // 显式 chmod，避免 umask 把原文件权限位（如 0600）放宽或收窄。
            fsSync.fchmodSync(outFd, mode);
            fsSync.fsyncSync(outFd);
            fsSync.closeSync(outFd);
            outFd = null;
            // 写入期间外部进程若改写文件，丢弃本次快照重试；同进程 ST 保存
            // 是同步操作，不会插入本同步临界区。跨进程并发写 settings.json
            // 不受支持（部署前置：同机只有一个 ST 实例启用非 chat）。
            let currentRaw;
            try {
                currentRaw = fsSync.readFileSync(file, 'utf8');
            } catch {
                currentRaw = null;
            }
            if (currentRaw !== raw) {
                try { fsSync.unlinkSync(tempFile); } catch { /* ignore */ }
                continue;
            }
            fsSync.renameSync(tempFile, file);
            return { ok: true, changed: true, matched: true, readable: true };
        } catch {
            if (outFd !== null) {
                try { fsSync.closeSync(outFd); } catch { /* ignore */ }
            }
            try { fsSync.unlinkSync(tempFile); } catch { /* ignore */ }
            return { ok: false, changed: false, matched: true, readable: true };
        }
    }
    // 连续冲突：不覆盖并发的设置保存，按写失败返回。
    return { ok: false, changed: false, matched: true, readable: true };
}

// settings 清理结果是否仍无法确认“URL 不再是插件 relay 目标”。不可读、写失败、
// 返回形态缺失都按未确认处理；只有明确成功或可读且未匹配才算已确认。
function urlClearUnresolved(result) {
    if (!result || typeof result !== 'object') return true;
    if (result.readable === false) return true;
    if (result.ok !== true) return true;
    return false;
}

module.exports = {
    readSettingsState,
    clearCustomUrlIfMatch,
    urlClearUnresolved,
    isEmptySetting,
};
