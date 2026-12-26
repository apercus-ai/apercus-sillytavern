'use strict';

// POST /memory/metadata 的聊天 JSONL header 读写适配器（api.md plugin-3.6）。
//
// 职责边界：
//   - 只写当前 req.user.directories 下的目标聊天文件；标识符由调用方严格校验，
//     这里只按校验后的 canonical 标识符构造路径，并逐级 lstat / realpath 拒绝
//     symlink / reparse，真实路径必须精确等于预期路径。
//   - 首行 header 以原始 Buffer 解析，保留 UTF-8 BOM、原换行风格（LF / CRLF /
//     header 无换行）与后续消息字节；只替换 chat_metadata 的 apercus_memory /
//     apercus_state 命名空间并写入新的 UUID v4 integrity。
//   - 读取与重建依据的完整字节、dev / ino / size / mtime 与 SHA-256 来自同一
//     fd 的同一次读取；临时文件在同目录以 O_CREAT|O_EXCL 创建、保留权限，
//     写完后按同一基线复核目标指纹，再原子 rename。
//   - 错误只抛固定 code，不带路径 / patch / slug / 聊天内容；文案由 core 映射。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');

const IS_WIN32 = process.platform === 'win32';
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
const READ_FLAGS = fs.constants.O_RDONLY | O_NOFOLLOW;
const TEMP_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
const READ_CHUNK_SIZE = 64 * 1024;
const TEMP_ATTEMPTS = 16;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const WINDOWS_RESERVED_CHARS = /[<>:"|?*]/;
const WINDOWS_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const PATH_SEPARATORS = /[\\/]/;
const WINDOWS_RESERVED_NAMES = new Set([
    'CON', 'PRN', 'AUX', 'NUL',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

class ChatMetadataStoreError extends Error {
    constructor(code) {
        super(code);
        this.name = 'ChatMetadataStoreError';
        this.code = code;
    }
}

function storeError(code) {
    return new ChatMetadataStoreError(code);
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 严格 canonical 标识符：拒绝空串、`.` / `..` 点段、路径分隔符、C0/C1 控制
// 字符、Windows 保留字符与设备名（大小写不敏感，带扩展名同样拒绝）、尾部点或空格。
function isCanonicalIdentifier(value) {
    if (typeof value !== 'string' || value.length === 0) return false;
    if (value === '.' || value === '..') return false;
    if (PATH_SEPARATORS.test(value)) return false;
    if (WINDOWS_CONTROL_CHARS.test(value)) return false;
    if (WINDOWS_RESERVED_CHARS.test(value)) return false;
    const last = value[value.length - 1];
    if (last === '.' || last === ' ') return false;
    const base = value.split('.')[0].toUpperCase();
    if (WINDOWS_RESERVED_NAMES.has(base)) return false;
    return true;
}

// 请求 JSON 任意层级对象（含数组内对象）出现自有 `__proto__` 键即拒绝。
function containsForbiddenProtoKey(value, seen) {
    if (value === null || typeof value !== 'object') return false;
    const visited = seen || new WeakSet();
    if (visited.has(value)) return false;
    visited.add(value);
    if (Object.prototype.hasOwnProperty.call(value, '__proto__')) return true;
    if (Array.isArray(value)) {
        for (const item of value) {
            if (containsForbiddenProtoKey(item, visited)) return true;
        }
        return false;
    }
    for (const key of Object.keys(value)) {
        if (containsForbiddenProtoKey(value[key], visited)) return true;
    }
    return false;
}

function samePath(a, b) {
    if (a === b) return true;
    return IS_WIN32 && a.toLowerCase() === b.toLowerCase();
}

// SillyTavern 1.19.1 默认 dataRoot 为相对路径（如 ./data），
// req.user.directories 会随之返回相对路径；按 ST 自身 fs 调用的同一
// 基准（服务端进程 cwd）解析为绝对路径后再做 contains / symlink 校验。
function resolveDirectoryPath(value) {
    if (typeof value !== 'string' || value.length === 0
        || value.indexOf('\0') !== -1) {
        return null;
    }
    try {
        const resolved = path.resolve(value);
        return path.isAbsolute(resolved) ? resolved : null;
    } catch {
        return null;
    }
}

// 返回从 root 到 candidate 的相对路径分段；越界 / 跨盘 / 绝对 path.relative 返回 null。
function relativeInsideRoot(root, candidate) {
    let rel;
    try {
        rel = path.relative(root, candidate);
    } catch {
        return null;
    }
    if (rel === '') return [];
    if (path.isAbsolute(rel)) return null;
    const segments = rel.split(path.sep);
    if (segments.some((segment) => segment === '..')) return null;
    return segments;
}

function targetSegmentsFor(target) {
    if (!target || typeof target !== 'object') throw storeError('forbidden');
    if (target.kind === 'single') {
        if (typeof target.avatarUrl !== 'string' || !target.avatarUrl.endsWith('.png')
            || !isCanonicalIdentifier(target.avatarUrl)) {
            throw storeError('forbidden');
        }
        const directoryName = target.avatarUrl.slice(0, -4);
        if (!isCanonicalIdentifier(directoryName) || !isCanonicalIdentifier(target.chatId)) {
            throw storeError('forbidden');
        }
        return [directoryName, `${target.chatId}.jsonl`];
    }
    if (target.kind === 'group') {
        if (!isCanonicalIdentifier(target.chatId)) throw storeError('forbidden');
        return [`${target.chatId}.jsonl`];
    }
    throw storeError('forbidden');
}

function defaultFsOps() {
    return {
        open: (...args) => fs.promises.open(...args),
        lstat: (...args) => fs.promises.lstat(...args),
        realpath: (...args) => fs.promises.realpath(...args),
        rename: (...args) => fs.promises.rename(...args),
        unlink: (...args) => fs.promises.unlink(...args),
    };
}

function resolveFsOps(options) {
    const ops = defaultFsOps();
    const custom = options && options.fs;
    if (custom) {
        for (const name of ['open', 'lstat', 'realpath', 'rename', 'unlink']) {
            if (typeof custom[name] === 'function') ops[name] = custom[name].bind(custom);
        }
    }
    return ops;
}

async function resolveRootDirectory(directories, ops) {
    if (!directories || typeof directories !== 'object') throw storeError('forbidden');
    const rootPath = resolveDirectoryPath(directories.root);
    if (!rootPath) throw storeError('forbidden');
    let rootStat;
    try {
        rootStat = await ops.lstat(rootPath, { bigint: true });
    } catch {
        throw storeError('forbidden');
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw storeError('forbidden');
    let rootReal;
    try {
        rootReal = await ops.realpath(rootPath);
    } catch {
        throw storeError('forbidden');
    }
    return { rootPath, rootReal };
}

function resolveBaseSegments(directories, kind, rootPath) {
    const baseRaw = kind === 'single' ? directories.chats : directories.groupChats;
    const baseResolved = resolveDirectoryPath(baseRaw);
    if (!baseResolved) throw storeError('forbidden');
    const baseRel = relativeInsideRoot(rootPath, baseResolved);
    if (baseRel === null) throw storeError('forbidden');
    return baseRel;
}

// 从 rootReal 逐级 lstat / realpath：任何一级是 symlink / reparse、类型不符或
// realpath 不等于当前预期路径都拒绝；缺失按 missingCode 映射。
async function walkPathSegments(startPath, segments, ops, missingCode, finalType) {
    let current = startPath;
    for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        if (segment === '' || segment === '.' || segment === '..') {
            throw storeError('forbidden');
        }
        current = path.join(current, segment);
        const isFinal = index === segments.length - 1;
        let stat;
        try {
            stat = await ops.lstat(current, { bigint: true });
        } catch (error) {
            if (error && error.code === 'ENOENT') throw storeError(missingCode);
            throw storeError('forbidden');
        }
        if (stat.isSymbolicLink()) throw storeError('forbidden');
        const mustBeDirectory = !isFinal || finalType === 'dir';
        if (mustBeDirectory) {
            if (!stat.isDirectory()) throw storeError('forbidden');
        } else if (!stat.isFile()) {
            throw storeError('forbidden');
        }
        let real;
        try {
            real = await ops.realpath(current);
        } catch {
            throw storeError('forbidden');
        }
        if (!samePath(real, current)) throw storeError('forbidden');
    }
    return current;
}

// /memory/metadata 路由前置校验：root、chats、groupChats 必须存在、为绝对路径、
// 位于 root 下且逐级非 symlink / reparse。single / group 都要求两个目录有效；
// 任何失败一律 forbidden（由 core 映射为 403）。
async function validateMetadataDirectories(directories) {
    const ops = defaultFsOps();
    const { rootPath, rootReal } = await resolveRootDirectory(directories, ops);
    for (const kind of ['single', 'group']) {
        const baseRel = resolveBaseSegments(directories, kind, rootPath);
        await walkPathSegments(rootReal, baseRel, ops, 'forbidden', 'dir');
    }
    return true;
}

function mtimeValue(stat) {
    return stat.mtimeNs !== undefined ? stat.mtimeNs : stat.mtimeMs;
}

function statsMatch(a, b) {
    return a.dev === b.dev
        && a.ino === b.ino
        && a.size === b.size
        && mtimeValue(a) === mtimeValue(b);
}

function baselineMatchesStat(baseline, stat) {
    return baseline.dev === stat.dev
        && baseline.ino === stat.ino
        && baseline.size === stat.size
        && baseline.mtime === mtimeValue(stat);
}

function baselinesEqual(a, b) {
    return a.dev === b.dev
        && a.ino === b.ino
        && a.size === b.size
        && a.mtime === b.mtime
        && a.sha256 === b.sha256;
}

function sha256Hex(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function parseHeaderBytes(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
        throw storeError('metadata_write_failed');
    }
    const hasBom = bytes.length >= 3
        && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    const start = hasBom ? 3 : 0;
    const lf = bytes.indexOf(0x0a, start);
    let contentEnd;
    let newlineBytes;
    let restStart;
    if (lf === -1) {
        contentEnd = bytes.length;
        newlineBytes = Buffer.alloc(0);
        restStart = bytes.length;
    } else if (lf > start && bytes[lf - 1] === 0x0d) {
        contentEnd = lf - 1;
        newlineBytes = bytes.subarray(lf - 1, lf + 1);
        restStart = lf + 1;
    } else {
        contentEnd = lf;
        newlineBytes = bytes.subarray(lf, lf + 1);
        restStart = lf + 1;
    }
    const headerBytes = bytes.subarray(start, contentEnd);
    if (headerBytes.length === 0) throw storeError('metadata_write_failed');
    let text;
    try {
        text = UTF8_DECODER.decode(headerBytes);
    } catch {
        throw storeError('metadata_write_failed');
    }
    let header;
    try {
        header = JSON.parse(text);
    } catch {
        throw storeError('metadata_write_failed');
    }
    if (!isPlainObject(header)) throw storeError('metadata_write_failed');
    if (!Object.prototype.hasOwnProperty.call(header, 'chat_metadata')
        || !isPlainObject(header.chat_metadata)) {
        throw storeError('metadata_write_failed');
    }
    return {
        hasBom,
        header,
        newlineBytes: Buffer.from(newlineBytes),
        restBytes: Buffer.from(bytes.subarray(restStart)),
    };
}

function namespaceAbsentOrEmpty(chatMetadata, key) {
    if (!Object.prototype.hasOwnProperty.call(chatMetadata, key)) return true;
    const value = chatMetadata[key];
    return isPlainObject(value) && Object.keys(value).length === 0;
}

// 校验磁盘 integrity / initialize / expectedIntegrity / 既有命名空间保护，
// 成功后生成新 UUID v4 并构造新 header（整命名空间替换，不递归 merge）。
function buildNextHeader(parsed, request) {
    const chatMetadata = parsed.header.chat_metadata;
    const hasIntegrity = Object.prototype.hasOwnProperty.call(chatMetadata, 'integrity');
    const diskIntegrity = hasIntegrity ? chatMetadata.integrity : undefined;
    let diskIntegrityEmpty;
    if (!hasIntegrity || diskIntegrity === null || diskIntegrity === '') {
        diskIntegrityEmpty = true;
    } else if (typeof diskIntegrity !== 'string') {
        // 非空但不是字符串：header 不合约，fail-closed。
        throw storeError('metadata_write_failed');
    } else {
        diskIntegrityEmpty = false;
    }
    if (!diskIntegrityEmpty) {
        if (typeof request.expectedIntegrity !== 'string'
            || request.expectedIntegrity.length === 0
            || request.expectedIntegrity !== diskIntegrity) {
            throw storeError('metadata_conflict');
        }
    } else {
        if (request.initialize !== true
            || typeof request.expectedIntegrity !== 'string'
            || request.expectedIntegrity.length === 0) {
            throw storeError('metadata_conflict');
        }
        if (!namespaceAbsentOrEmpty(chatMetadata, 'apercus_memory')
            || !namespaceAbsentOrEmpty(chatMetadata, 'apercus_state')) {
            throw storeError('metadata_conflict');
        }
    }
    const nextIntegrity = crypto.randomUUID();
    const nextMetadata = { ...chatMetadata };
    const patch = isPlainObject(request.patch) ? request.patch : {};
    for (const key of Object.keys(patch)) {
        if (key !== 'apercus_memory' && key !== 'apercus_state') continue;
        nextMetadata[key] = patch[key];
    }
    nextMetadata.integrity = nextIntegrity;
    const nextHeader = { ...parsed.header, chat_metadata: nextMetadata };
    return { header: nextHeader, integrity: nextIntegrity };
}

function buildUpdatedBytes(parsed, nextHeader) {
    let headerText;
    try {
        headerText = JSON.stringify(nextHeader);
    } catch {
        throw storeError('metadata_write_failed');
    }
    if (typeof headerText !== 'string') throw storeError('metadata_write_failed');
    const parts = [];
    if (parsed.hasBom) parts.push(UTF8_BOM);
    parts.push(Buffer.from(headerText, 'utf8'));
    if (parsed.newlineBytes.length > 0) parts.push(parsed.newlineBytes);
    if (parsed.restBytes.length > 0) parts.push(parsed.restBytes);
    return Buffer.concat(parts);
}

function createChatMetadataStore(options) {
    const ops = resolveFsOps(options);

    // 逐级定位目标：root 与 chats / groupChats 必须在 root 内，每一级 lstat
    // 非 symlink / 类型正确，且 realpath 精确等于当前预期路径（非前缀匹配）。
    async function resolveTarget(directories, target) {
        const targetSegments = targetSegmentsFor(target);
        const { rootPath, rootReal } = await resolveRootDirectory(directories, ops);
        const baseRel = resolveBaseSegments(directories, target.kind, rootPath);
        const basePath = await walkPathSegments(rootReal, baseRel, ops, 'forbidden', 'dir');
        const expectedPath = await walkPathSegments(
            basePath,
            targetSegments,
            ops,
            'chat_not_found',
            'file',
        );
        return { path: expectedPath, dir: path.dirname(expectedPath) };
    }

    async function readAllFromHandle(handle, maxSize) {
        const chunks = [];
        let total = 0;
        while (true) {
            const chunk = Buffer.allocUnsafe(READ_CHUNK_SIZE);
            let result;
            try {
                result = await handle.read(chunk, 0, chunk.length, null);
            } catch (error) {
                if (error instanceof ChatMetadataStoreError) throw error;
                throw storeError('metadata_write_failed');
            }
            const bytesRead = result && result.bytesRead;
            if (!bytesRead) break;
            total += bytesRead;
            if (BigInt(total) > maxSize) throw storeError('metadata_conflict');
            chunks.push(chunk.subarray(0, bytesRead));
        }
        return Buffer.concat(chunks, total);
    }

    // 从同一 fd 读取完整字节与前后 stat 快照；目标在读取期间变化直接 conflict。
    async function readBaseline(targetPath) {
        let handle = null;
        try {
            try {
                handle = await ops.open(targetPath, READ_FLAGS);
            } catch (error) {
                if (error && error.code === 'ENOENT') throw storeError('chat_not_found');
                if (error && (error.code === 'ELOOP' || error.code === 'EMLINK')) {
                    throw storeError('forbidden');
                }
                throw storeError('metadata_write_failed');
            }
            let before;
            try {
                before = await handle.stat({ bigint: true });
            } catch {
                throw storeError('metadata_write_failed');
            }
            if (!before.isFile()) throw storeError('forbidden');
            // 打开后立刻用路径 lstat 与 fd stat 对齐，避免 open 与先前 resolve 之间被替换。
            let pathStat;
            try {
                pathStat = await ops.lstat(targetPath, { bigint: true });
            } catch (error) {
                if (error && error.code === 'ENOENT') throw storeError('chat_not_found');
                throw storeError('forbidden');
            }
            if (pathStat.isSymbolicLink() || !pathStat.isFile()) throw storeError('forbidden');
            if (!statsMatch(before, pathStat)) throw storeError('metadata_conflict');
            const bytes = await readAllFromHandle(handle, before.size);
            let after;
            try {
                after = await handle.stat({ bigint: true });
            } catch {
                throw storeError('metadata_write_failed');
            }
            if (!statsMatch(before, after) || BigInt(bytes.length) !== after.size) {
                throw storeError('metadata_conflict');
            }
            const digest = sha256Hex(bytes);
            return {
                bytes,
                baseline: {
                    dev: before.dev,
                    ino: before.ino,
                    size: before.size,
                    mtime: mtimeValue(before),
                    sha256: digest,
                    mode: Number(before.mode & 0o7777n),
                },
            };
        } finally {
            if (handle) {
                try {
                    await handle.close();
                } catch {
                    // 读取已结束；关闭失败不覆盖已得到的结论。
                }
            }
        }
    }

    async function verifyPathStatMatches(directories, target, expectedPath, baseline) {
        let resolved;
        try {
            resolved = await resolveTarget(directories, target);
        } catch {
            throw storeError('metadata_conflict');
        }
        if (!samePath(resolved.path, expectedPath)) throw storeError('metadata_conflict');
        let stat;
        try {
            stat = await ops.lstat(expectedPath, { bigint: true });
        } catch {
            throw storeError('metadata_conflict');
        }
        if (stat.isSymbolicLink() || !stat.isFile() || !baselineMatchesStat(baseline, stat)) {
            throw storeError('metadata_conflict');
        }
    }

    // 写前按同一基线复核目标 dev / ino / size / mtime 与内容 SHA-256。
    async function verifyTargetFingerprint(directories, target, expectedPath, baseline) {
        try {
            const resolved = await resolveTarget(directories, target);
            if (!samePath(resolved.path, expectedPath)) return false;
            const current = await readBaseline(expectedPath);
            return baselinesEqual(baseline, current.baseline);
        } catch {
            return false;
        }
    }

    async function createTempFile(dir, mode) {
        for (let attempt = 0; attempt < TEMP_ATTEMPTS; attempt += 1) {
            const name = `.apercus-metadata-${crypto.randomBytes(12).toString('hex')}.tmp`;
            const tempPath = path.join(dir, name);
            try {
                const handle = await ops.open(tempPath, TEMP_FLAGS, mode);
                return { path: tempPath, handle };
            } catch (error) {
                if (error && error.code === 'EEXIST') continue;
                throw storeError('metadata_write_failed');
            }
        }
        throw storeError('metadata_write_failed');
    }

    async function writeAll(handle, data) {
        let offset = 0;
        while (offset < data.length) {
            let result;
            try {
                result = await handle.write(data, offset, data.length - offset, null);
            } catch (error) {
                if (error instanceof ChatMetadataStoreError) throw error;
                throw storeError('metadata_write_failed');
            }
            const bytesWritten = result && result.bytesWritten;
            if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
                throw storeError('metadata_write_failed');
            }
            offset += bytesWritten;
        }
    }

    async function writeAtomically(directories, target, targetPath, data, mode, baseline) {
        let tempPath = null;
        let tempHandle = null;
        try {
            const created = await createTempFile(path.dirname(targetPath), mode);
            tempPath = created.path;
            tempHandle = created.handle;
            await writeAll(tempHandle, data);
            try {
                await tempHandle.chmod(mode);
            } catch {
                throw storeError('metadata_write_failed');
            }
            try {
                await tempHandle.close();
            } catch {
                throw storeError('metadata_write_failed');
            }
            tempHandle = null;
            const stable = await verifyTargetFingerprint(directories, target, targetPath, baseline);
            if (!stable) throw storeError('metadata_conflict');
            try {
                await ops.rename(tempPath, targetPath);
            } catch {
                throw storeError('metadata_write_failed');
            }
            tempPath = null;
        } catch (error) {
            let cleanupFailed = false;
            if (tempHandle) {
                try {
                    await tempHandle.close();
                } catch {
                    cleanupFailed = true;
                }
                tempHandle = null;
            }
            if (tempPath) {
                try {
                    await ops.unlink(tempPath);
                } catch (unlinkError) {
                    if (!unlinkError || unlinkError.code !== 'ENOENT') cleanupFailed = true;
                }
                tempPath = null;
            }
            if (cleanupFailed) throw storeError('metadata_write_failed');
            if (error instanceof ChatMetadataStoreError) throw error;
            throw storeError('metadata_write_failed');
        }
    }

    async function writeMetadata(directories, request) {
        const target = request && request.target;
        const resolved = await resolveTarget(directories, target);
        const targetPath = resolved.path;
        const { bytes: originalBytes, baseline } = await readBaseline(targetPath);
        await verifyPathStatMatches(directories, target, targetPath, baseline);
        const parsed = parseHeaderBytes(originalBytes);
        const next = buildNextHeader(parsed, request);
        const updatedBytes = buildUpdatedBytes(parsed, next.header);
        await writeAtomically(
            directories,
            target,
            targetPath,
            updatedBytes,
            baseline.mode,
            baseline,
        );
        return { ok: true, integrity: next.integrity };
    }

    return { writeMetadata };
}

module.exports = {
    createChatMetadataStore,
    ChatMetadataStoreError,
    isCanonicalIdentifier,
    containsForbiddenProtoKey,
    validateMetadataDirectories,
};
