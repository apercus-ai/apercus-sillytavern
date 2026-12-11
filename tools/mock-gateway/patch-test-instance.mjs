// Test-instance only: copy the plugin into a SillyTavern install and point its
// origin constants at the local mock gateway. The repository copies are never
// modified; normal deployments keep the compile-time gateway/api hosts.
//
// Usage:
//   node tools/mock-gateway/patch-test-instance.mjs \
//     --server <ST>/plugins/apercus-gateway \
//     --ui <ST>/data/<user>/extensions/apercus-gateway \
//     --base http://127.0.0.1:9100
//   node ... --restore --server ... --ui ...
//
// Safety:
//   - only loopback mock base URLs are accepted;
//   - deployment targets must be outside this repository;
//   - each target must look like a plugin deployment directory (marker files),
//     so pointing --server at an ST root cannot overwrite SillyTavern itself;
//   - a deployment whose user data still holds a real binding secret is
//     refused: patching it would aim a live login credential at loopback;
//   - a manifest records, per file, whether the patch created it (nothing to
//     restore) or backed up an original; --restore only touches those files,
//     so a fresh-install mock can never be mistaken for a pristine original.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER_SOURCE = path.join(ROOT, 'server');
const UI_SOURCE = path.join(ROOT, 'ui');
const SERVER_FILES = [
    'index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
    'secrets-binding.js', 'package.json',
];
const UI_FILES = ['index.js', 'logic.mjs', 'style.css', 'manifest.json'];
// 每个目标目录必须是一条插件部署：缺这些文件名说明指错了地方（ST 根、
// 用户数据目录等），覆盖会毁掉宿主文件。
// ST 把 secret 按用户存到 <ST>/data/<handle>/secrets.json（Manager 以
// req.user.directories 为作用域），既不在插件目录也不在扩展目录里。
const SECRETS_FILE = 'secrets.json';
const BINDING_NAMESPACE = 'apercus_gateway';
const BACKUP_SUFFIX = '.mock-patch-backup';
const MANIFEST_FILE = '.mock-patch-manifest.json';

function parseArgs(argv) {
    const args = { restore: false, base: 'http://127.0.0.1:9100' };
    for (let index = 0; index < argv.length; index += 1) {
        const item = argv[index];
        if (item === '--restore') {
            args.restore = true;
        } else if (item === '--server' || item === '--ui' || item === '--base' || item === '--data') {
            const value = argv[index + 1];
            if (!value) throw new Error(`missing value for ${item}`);
            args[item.slice(2)] = value;
            index += 1;
        } else {
            throw new Error(`unknown argument: ${item}`);
        }
    }
    if (!args.server || !args.ui) {
        throw new Error('both --server and --ui deployment directories are required');
    }
    return args;
}

function assertLocalBase(base) {
    let parsed;
    try {
        parsed = new URL(base);
    } catch {
        throw new Error('--base must be a valid URL');
    }
    if (parsed.protocol !== 'http:') throw new Error('--base must use http (local mock only)');
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
        throw new Error('--base host must be loopback (127.0.0.1/localhost)');
    }
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
        throw new Error('--base must be an origin without path/query/hash');
    }
    // The mock always advertises 127.0.0.1; canonicalize localhost so the
    // patched authorize validators match the URL actually returned.
    const port = parsed.port || '80';
    return { base: `http://127.0.0.1:${port}`, host: '127.0.0.1', port };
}

function assertDeployTarget(target, label) {
    const resolved = path.resolve(target);
    const relative = path.relative(ROOT, resolved);
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
        throw new Error(`--${label} must not point inside the repository (${resolved})`);
    }
    return resolved;
}

// 目标必须是插件部署目录，而不是 ST 根/用户目录或别的扩展：缺标记文件、
// 或标记文件不是本插件的（同名文件在 ST 侧很常见）即拒绝。目录不存在时
// 只有 --force-create 才允许新建（全新安装），避免把拼错的路径当成新装。
function pluginIdentity(targetDir, label) {
    const file = path.join(targetDir, label === 'server' ? 'package.json' : 'manifest.json');
    let parsed = null;
    try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    return [parsed.name, parsed.display_name]
        .filter((value) => typeof value === 'string')
        .map((value) => value.toLowerCase().replace(/[^a-z0-9]/g, ''));
}

// allowMissing：全新安装（目录不存在或为空）放行。
// allowPartial：恢复模式。恢复会按清单删掉补丁新建的文件（created），也可能
// 在上一轮中断时停在中途，所以恢复时文件不齐是正常的——前提是清单还在。
function assertPluginLayout(targetDir, label, files, allowMissing, allowPartial) {
    let exists = false;
    try {
        exists = fs.statSync(targetDir).isDirectory();
    } catch {
        exists = false;
    }
    if (!exists) {
        if (allowMissing || allowPartial) return;
        throw new Error(`--${label} directory does not exist: ${targetDir}`);
    }
    const entries = fs.readdirSync(targetDir);
    if ((allowMissing || allowPartial) && entries.length === 0) return;
    let missing = null;
    for (const name of files) {
        const file = path.join(targetDir, name);
        let content = null;
        try {
            content = fs.readFileSync(file, 'utf8');
        } catch {
            content = null;
        }
        if (content === null) {
            missing = name;
            break;
        }
    }
    if (allowPartial) {
        // 恢复中途可能只剩恢复标记：created 文件已删、清单也已 commit 掉。
        if (fs.existsSync(markerPath(targetDir))) return;
        // 只有**清单在**才可能是恢复中途（created 已删、备份尚在）。仅凭
        // 备份文件的存在不足以证明这是本插件的部署，没有清单的一侧必须
        // 走下面的严格校验。
        if (fs.existsSync(manifestPath(targetDir))) return;
    }
    if (missing !== null) {
        throw new Error(
            `--${label} does not look like an apercus-gateway plugin directory `
            + `(missing ${missing} in ${targetDir}); refusing to overwrite`,
        );
    }
    // 身份指纹：文件齐了也不够——别的扩展同样有 index.js/manifest.json。
    // 只看本插件自己的标识字段（package name / manifest display_name），
    // 不能在整个元数据文件里搜子串：别的扩展在 author/description 里提一句
    // Apercus 就会被当成部署目标并覆盖。
    const identities = pluginIdentity(targetDir, label);
    if (!identities || !identities.some((value) => value.startsWith('apercus'))) {
        throw new Error(
            `--${label} is not an apercus-gateway deployment (package/manifest `
            + 'identifier does not start with apercus); refusing to overwrite',
        );
    }
}

// 读取一个 handle 的 secrets.json。三种结果，调用方必须区分：
//   { kind: 'absent' }        —— 确实没有这个文件（ENOENT/ENOTDIR），无绑定；
//   { kind: 'unreadable', code } —— 权限/IO 等，无法确认是否持有凭据；
//   { kind: 'content', raw }  —— 读到了。
// 所有对 secrets.json 的存在性判断都必须走这里：散落的 existsSync 会把
// 「读不了」当成「没有」，而 ST 服务进程可能读得到那份活凭据。
function readSecretsFile(dataDir) {
    const secretsPath = path.join(dataDir, SECRETS_FILE);
    try {
        return { kind: 'content', path: secretsPath, raw: fs.readFileSync(secretsPath, 'utf8') };
    } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
            return { kind: 'absent', path: secretsPath };
        }
        return { kind: 'unreadable', path: secretsPath, code: (error && error.code) || 'read error' };
    }
}

// 目录里是否**可能**有 secrets.json：只用于「要不要进一步检查」的筛选，
// 与 readSecretsFile 不同——它读不了时必须按「可能有」处理（返回 true），
// 绝不能用 existsSync 把不可读当成不存在。
function mayOwnSecrets(dataDir) {
    const result = readSecretsFile(dataDir);
    if (result.kind === 'unreadable') return true;
    return result.kind === 'content';
}

// 目标部署仍持有真实登录信封 → 拒绝。
//
// 两点都必须覆盖：
//   1. 位置：ST 把 secret 存在 <ST>/data/<handle>/secrets.json（Manager 以
//      req.user.directories 为作用域），不在插件目录里。
//   2. 范围：服务端插件是**全局**的（<ST>/plugins 对所有 handle 生效）。
//      只检查 --ui 对应的那个 handle 不够——另一个 handle 仍有绑定，它的
//      /status 探活就会把真实 Bearer 发到 loopback。
// 因此扫 <ST>/data 下每个 handle，外加显式 --data 指定的目录（只增不减）。
function assertNoLiveBinding(dataDirs) {
    for (const dataDir of dataDirs) {
        assertNoLiveBindingIn(dataDir);
    }
}

function assertNoLiveBindingIn(dataDir) {
    const result = readSecretsFile(dataDir);
    if (result.kind === 'absent') return;
    if (result.kind === 'unreadable') {
        // 读不了（权限、IO、路径是目录）时无法确认它是否还持有凭据，而 ST
        // 服务进程可能读得到——按干净放行，重启后那份真实 Bearer 就会发到
        // loopback。
        throw new Error(
            `cannot read ${result.path} (${result.code}); `
            + 'refusing to patch an instance whose credentials cannot be checked',
        );
    }
    const raw = result.raw;
    let parsed = null;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error(`unreadable secrets.json at ${result.path}; refusing to patch`);
    }
    const namespace = parsed && typeof parsed === 'object' ? parsed[BINDING_NAMESPACE] : undefined;
    const present = Array.isArray(namespace)
        ? namespace.length > 0
        : namespace !== undefined && namespace !== null && namespace !== '';
    if (present) {
        throw new Error(
            `the user data at ${result.path} still holds a real ${BINDING_NAMESPACE} binding; `
            + 'log out before mocking so live credentials cannot reach loopback',
        );
    }
}

// 由 server 部署路径推断 ST 安装根：<ST>/plugins/apercus-gateway。
// 比从 UI 路径推断更可靠——UI 目录的层级随安装方式变化（全局扩展、
// 用户扩展、自定义目录名）。
function inferInstallRoot(serverDir) {
    return path.resolve(serverDir, '..', '..');
}

// 列出 <ST>/data 下的 handle 目录。读不了 data 根（非 ENOENT）时必须拒绝：
// 无法枚举的 handle 同样可能有活绑定，跳过的就是一个未检查的凭据出口。
// 符号链接的 handle 目录也算——ST 允许，扫描不能因此漏掉它。
function listHandleDirs(dataRoot) {
    let entries = [];
    try {
        entries = fs.readdirSync(dataRoot, { withFileTypes: true });
    } catch (error) {
        if (error && error.code === 'ENOENT') return [];
        throw new Error(
            `cannot scan ${dataRoot} (${(error && error.code) || 'read error'}); `
            + 'refusing to patch without checking every user handle',
        );
    }
    return entries
        .map((entry) => path.join(dataRoot, entry.name))
        .filter((dir) => {
            try {
                return fs.statSync(dir).isDirectory();
            } catch (error) {
                // 符号链接指向的目标可能临时不可达；跳过等于少查一个 handle。
                if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
                throw new Error(
                    `cannot stat ${dir} (${(error && error.code) || 'stat error'}); `
                    + 'refusing to patch without checking every user handle',
                );
            }
        });
}

// 数据根是否存在（哪怕里面还没有 handle）。用于区分「枚举结果为空，但
// 范围是完整的」与「数据根根本不在推测的位置」。
function dataRootExists(dataRoot) {
    try {
        return fs.statSync(dataRoot).isDirectory();
    } catch {
        return false;
    }
}

// ST 的 config.yaml 可以把数据目录搬到别处（`dataRoot: ./data-extra`）。
// 这里刻意只认**最简单的三种写法**，不做通用 YAML：
//   1. 未加引号且不含引号字符：./data-extra
//   2. 双引号包裹："./data-extra"
//   3. 单引号包裹且内部不含单引号：'./data-extra'
// 值后可跟 ` # 注释`。任何超出这三种的写法（单引号里的 YAML 转义 ''、
// 双引号里的反斜杠转义、块标量、锚点等）一律返回 'unparsed'，由调用方
// 拒绝并要求 --data 显式指定——猜错的代价是把一份活凭据指向 loopback，
// 猜对没有收益（用户多打四个字符而已）。
function configuredDataRoot(serverDir) {
    const installRoot = inferInstallRoot(serverDir);
    let text = null;
    for (const name of ['config.yaml', 'config.yml']) {
        try {
            text = fs.readFileSync(path.join(installRoot, name), 'utf8');
            break;
        } catch {
            text = null;
        }
    }
    if (typeof text !== 'string') return null;
    for (const line of text.split(/\r?\n/)) {
        const match = /^\s*dataRoot\s*:\s*(.*)$/.exec(line);
        if (!match) continue;
        const raw = match[1].trim();
        if (raw === '' || raw === 'null' || raw === '~') return null;
        // 块标量（| / >）、锚点、别名、流式集合：都不是单个路径标量。
        // 必须显式识别成不可解析——否则 `|` 会被当成一个叫 "|" 的目录名，
        // 落到「数据根不存在」的路径上，空默认目录反而顶了上来。
        if (/^[|>&*![{]/.test(raw)) return { unparsed: raw };

        let value;
        if (raw[0] === '"') {
            // 双引号：找到第一个双引号结尾，其后只能是空白或注释。
            const close = raw.indexOf('"', 1);
            if (close < 0) return { unparsed: raw };
            value = raw.slice(1, close);
            const rest = raw.slice(close + 1).trim();
            if (rest !== '' && !rest.startsWith('#')) return { unparsed: raw };
            // 双引号内的反斜杠转义（如 \"）超出支持范围。
            if (value.includes('\\')) return { unparsed: raw };
        } else if (raw[0] === '\'') {
            // 单引号：找到第一个单引号结尾，其后只能是空白或注释。
            const close = raw.indexOf('\'', 1);
            if (close < 0) return { unparsed: raw };
            value = raw.slice(1, close);
            const rest = raw.slice(close + 1).trim();
            if (rest !== '' && !rest.startsWith('#')) return { unparsed: raw };
            // YAML 单引号内部的 '' 是转义，超出支持范围——不能把第一个 '
            // 当结尾，那样 `'./Bob''s-data'` 会被截成 ./Bob。
            if (raw.slice(close + 1).includes('\'')) return { unparsed: raw };
        } else {
            // 未加引号：只有行首或空白之后的 # 才是注释。
            let cut = raw.length;
            for (let index = 0; index < raw.length; index += 1) {
                if (raw[index] === '#' && (index === 0 || /\s/.test(raw[index - 1]))) {
                    cut = index;
                    break;
                }
            }
            value = raw.slice(0, cut).trim();
        }

        if (value === '') return null;
        return { root: path.resolve(installRoot, value) };
    }
    return null;
}

// 收集需要检查的 handle 目录。服务端插件是全局的，所有 handle 的绑定都
// 必须查——查不全就等于放生一个能把真实 Bearer 发到 loopback 的出口。
//
// 三个来源：
//   1. 由 --server 推断出的 <ST>/data/<handle>（常规安装）；
//   2. --ui 所在的 handle，以及（按用户安装时）它的兄弟 handle；
//   3. --data 指定的目录、它的子目录，以及它所在父目录下的兄弟目录。
// 显式 --data 只是追加，绝不替代 1/2。
//
// 关键纪律：**只有真的枚举到一个数据根，才算查完。** 全局扩展（<ST>/extensions）
// + 自定义数据目录时，1 和 2 都给不出数据根；此时若没有 --data，扫描是
// 不完整的，必须拒绝而不是按通过返回。判据是「是否枚举到过某个数据根」，
// 不是「dirs 非空」——后者在只查到 UI 自己那一层时也成立。
// 反过来，--data 指向的目录**同时**按「根」和「handle」两种解释展开：
// 不能凭有没有 secrets.json 二选一——一个还没登录过的 handle 也没有这个
// 文件，被当成根就只查它的子目录，反而漏掉旁边的活凭据。
function collectDataDirs(serverDir, uiDir, explicit) {
    const dirs = new Set();
    let enumeratedRoot = false;

    // 枚举一个数据根：它的每个子目录（handle）连同根自身都纳入检查。
    // 根本身没有 secrets.json 就是「无绑定」，多查一项无副作用。
    const addRoot = (root) => {
        if (!dataRootExists(root)) return false;
        enumeratedRoot = true;
        for (const dir of listHandleDirs(root)) dirs.add(dir);
        dirs.add(root);
        return true;
    };

    const defaultDataRoot = path.join(inferInstallRoot(serverDir), 'data');
    const configured = configuredDataRoot(serverDir);
    // 配置里写了一个我们不敢确认的值：不能退回默认位置猜。默认位置可能
    // 是空的，而真正的 handle 在配置指向的地方——猜错就是放生一份活凭据。
    if (configured && configured.unparsed !== undefined) {
        throw new Error(
            `cannot parse the dataRoot value in ${path.join(inferInstallRoot(serverDir), 'config.yaml')} `
            + `(${JSON.stringify(configured.unparsed)}); use a plain or simply-quoted path, `
            + 'or pass --data <ST data root> so every user handle is checked',
        );
    }
    const configuredRoot = configured ? configured.root : null;
    // 1) 数据根：config.yaml 的 dataRoot 优先，其次惯例的 <ST>/data。
    //    配了 dataRoot 时**不**再拿默认位置当「已枚举」的证据——那里的
    //    残留目录不代表 ST 真的在用，真正的 handle 在配置指向的地方。
    const installDataRoot = configuredRoot || defaultDataRoot;
    addRoot(installDataRoot);
    if (installDataRoot !== defaultDataRoot) addRoot(defaultDataRoot);

    // 2) UI 所在 handle，以及按用户布局时的兄弟 handle。
    //    <data>/<handle>/extensions/<ext> 中 uiDir 的上一级是 extensions，
    //    再上两级是 <handle>、三级是数据根。
    //    路径形状与全局扩展 <ST>/extensions/<ext> 完全相同，必须再判结构：
    //    候选数据根就是安装根、或里面有 plugins/（那是 ST 根而不是 data），
    //    都不算数据根——否则会把 <ST>/plugins、<ST>/public 当成 handle 扫
    //    一遍，还误以为枚举完整。
    const uiUserDir = path.resolve(uiDir, '..', '..');
    if (path.basename(path.dirname(uiDir)) === 'extensions') {
        const candidateRoot = path.dirname(uiUserDir);
        const looksLikeInstallRoot = candidateRoot === inferInstallRoot(serverDir)
            || path.basename(candidateRoot) === 'plugins'
            || candidateRoot === path.dirname(inferInstallRoot(serverDir))
            || fs.existsSync(path.join(candidateRoot, 'plugins'));
        if (!looksLikeInstallRoot) addRoot(candidateRoot);
    }
    dirs.add(uiUserDir);

    // 3) 显式 --data：只追加。三类都查，不做二选一：
    //    - 它自己（可能就是一个 handle，或根上也放了 secrets.json）；
    //    - 它的子目录（把它当数据根）；
    //    - 它的兄弟目录里带 secrets.json 的那些（把它当 handle）。兄弟
    //      只在父目录就是数据根时才该找——否则会去扫系统临时目录这类
    //      无关的父级。判据用「兄弟里有 secrets.json」而非目录名：
    //      一份活凭据必然有该文件，所以不会漏。
    if (explicit) {
        const resolved = path.resolve(explicit);
        let isDir = false;
        try {
            isDir = fs.statSync(resolved).isDirectory();
        } catch {
            isDir = false;
        }
        if (!isDir) throw new Error(`--data is not a directory: ${resolved}`);
        dirs.add(resolved);
        for (const dir of listHandleDirs(resolved)) dirs.add(dir);
        const parent = path.dirname(resolved);
        // 只有当父目录里存在**别的**带 secrets.json 的子目录时，父目录才像
        // 数据根、resolved 才像其中一个 handle。这个判据同时避开系统临时
        // 目录这类无关父级（那里没有第二个 handle）。
        // 枚举失败不能当空结果：读不了的兄弟目录里可能正有一份活凭据，
        // 放行 = 把它的下一次探活指向 loopback。
        let entries;
        try {
            entries = fs.readdirSync(parent, { withFileTypes: true });
        } catch (error) {
            if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
                entries = [];
            } else {
                throw new Error(
                    `cannot enumerate the sibling handles of ${resolved} under ${parent} `
                    + `(${(error && error.code) || 'read error'}); refusing to patch without `
                    + 'checking every user handle (pass the data root itself as --data)',
                );
            }
        }
        for (const entry of entries) {
            const dir = path.join(parent, entry.name);
            if (dir === resolved) continue;
            // 必须走 mayOwnSecrets：读不了的 handle 要按「可能有凭据」纳入
            // 检查（随后由 assertNoLiveBindingIn 报错），不能用 existsSync
            // 把它当成没有 secrets.json 就跳过。
            if (mayOwnSecrets(dir)) dirs.add(dir);
        }
        enumeratedRoot = true;
    }

    // 全新安装：部署目录还不存在或还是空的（用户还没装过插件）。此时接口
    // 侧也没有任何 handle 可查，要求数据根只会让「先打补丁再首次启动」这
    // 条正常路径失败。只有部署目录里确实已有文件时才要求定位数据根。
    const deployDirsHaveFiles = [serverDir, uiDir].some((dir) => {
        try {
            return fs.readdirSync(dir).length > 0;
        } catch {
            return false;
        }
    });
    if (!enumeratedRoot && deployDirsHaveFiles) {
        throw new Error(
            'cannot locate the SillyTavern data root to check for live bindings '
            + `(tried ${installDataRoot}); pass --data <ST data root> so every user handle is `
            + 'checked, or an unchecked credential could reach loopback',
        );
    }
    return [...dirs];
}

// 清单记录每个文件的来源：created（全新安装时由补丁创建，恢复即删除）或
// backed-up（原文件已备份，恢复时写回）。没有清单就无法区分「干净的原始
// 文件」与「上一次补丁写进去的 loopback 文件」——第二次 patch 会把后者当
// 原始文件再备份一次，恢复后仍指向 mock。
function manifestPath(targetDir) {
    return path.join(targetDir, MANIFEST_FILE);
}

// 读清单分三态，调用方必须区分：
//   - missing：确实没有清单（从未打过补丁，或已正常恢复并删除）；
//   - ok：条目可用的清单；
//   - broken：文件在、但读不了或形态不对。
// 「读不了」按无历史处理会让第二次 patch 把已打过补丁的文件当成原件备份，
// 覆盖仅存的原件——恢复后部署仍指向 loopback。
function readManifest(targetDir) {
    let raw;
    try {
        raw = fs.readFileSync(manifestPath(targetDir), 'utf8');
    } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
            return { status: 'missing', files: {} };
        }
        return { status: 'broken', files: {}, error };
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        return { status: 'broken', files: {}, error };
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.files || typeof parsed.files !== 'object') {
        return { status: 'broken', files: {}, error: new Error('unexpected manifest shape') };
    }
    return { status: 'ok', files: parsed.files };
}

function writeManifest(targetDir, manifest) {
    fs.writeFileSync(manifestPath(targetDir), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

// 清单说 files 里每个文件都有来源记录，且取值只能是 created/backed-up。
// 缺条目时恢复会静默跳过那个文件（客户端仍指向 loopback）却报成功；
// 所以恢复前和备份前都要求完整。
function assertManifestEntries(manifest, files, targetDir) {
    for (const name of files) {
        const kind = manifest.files[name];
        if (kind !== 'created' && kind !== 'backed-up') {
            throw new Error(
                `${targetDir} has an incomplete ${MANIFEST_FILE} (no valid entry for ${name}); `
                + 'reinstall the plugin copy before patching or restoring',
            );
        }
    }
}

// 生产构建里必然出现、补丁会替换掉的编译期常量。清单丢失时用它判断目标
// 文件是否已被打过补丁：仍带生产常量＝干净原件，可以备份；少了＝可能已是
// mock 内容，拒绝覆盖。
// 逐文件核对，不能搜整份文件里的 loopback 字面量——core.js 的 Host 允许
// 清单本身就有 127.0.0.1。
const PRODUCTION_MARKERS = {
    server: {
        'gateway-client.js': [
            "const PORTAL_ORIGIN = 'https://gateway.apercus.ai';",
            "const GATEWAY_HOST = 'gateway.apercus.ai';",
        ],
        'core.js': ["const DATA_ORIGIN = 'https://api.apercus.ai';"],
    },
    ui: {
        'logic.mjs': ["export const GATEWAY_HOST = 'gateway.apercus.ai';"],
    },
};

// 对**没有来源记录**的文件逐个核实，只有两种情况允许备份：
//   1. 文件不存在——随后会标成 created（补丁新建），首次装到空目录仍可行；
//   2. 文件存在且仍带生产常量——能证明它没被补丁改过。
// 没有标记规范的文件（index.js/style.css 等补丁原样复制的）无法自证，
// 但它们也永远不会被补丁改写；真正的兜底是备份路径本身：backupFiles 用
// COPYFILE_EXCL 写备份，目标已存在（上一次补丁留下的原件）就拒绝，
// 所以这类文件不可能被 mock 内容覆盖。
function assertUnrecordedSafe(targetDir, label, files) {
    for (const name of files) {
        const expected = (PRODUCTION_MARKERS[label] || {})[name];
        if (!expected) continue;
        const file = path.join(targetDir, name);
        let content;
        try {
            content = fs.readFileSync(file, 'utf8');
        } catch (error) {
            if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) continue;
            throw new Error(
                `cannot read ${file} while ${targetDir} has no record of what was patched; `
                + 'refusing to back it up as the original',
            );
        }
        for (const marker of expected) {
            if (!content.includes(marker)) {
                throw new Error(
                    `${file} no longer contains the production origin marker (${marker}) and `
                    + `${targetDir} has no usable ${MANIFEST_FILE} entry for it; refusing to back up `
                    + 'a possibly patched file as the original',
                );
            }
        }
    }
}

// 首次 patch 前保存原文件；已由补丁创建的文件不再备份（否则会把 mock 内容
// 当原件）。返回本次的清单。
function backupFiles(targetDir, files, label) {
    const manifest = readManifest(targetDir);
    if (manifest.status === 'broken') {
        throw new Error(
            `${manifestPath(targetDir)} exists but cannot be read; refusing to treat current files `
            + 'as originals (they may already be mocked)',
        );
    }
    if (manifest.status === 'missing') {
        // 没有清单：可能从未打过补丁，也可能清单丢了而后文件已被打补丁。
        // 文件本身必须仍带生产常量才按原件处理。
        assertUnrecordedSafe(targetDir, label, files);
    } else {
        // 已有清单：对**缺条目**的文件不能当作原件。插件升级会新增文件，
        // 所以缺条目本身合法，但那几份文件必须仍带生产常量才能备份——
        // 清单被截断时正是这些条目不见了，此时部署里的同名文件可能已是
        // mock 内容，覆盖备份就毁掉唯一原件。非法取值同样拒绝。
        const invalid = files.filter((name) => {
            const kind = manifest.files[name];
            return kind !== undefined && kind !== 'created' && kind !== 'backed-up';
        });
        if (invalid.length > 0) {
            throw new Error(
                `${targetDir} manifest has invalid entries for ${invalid.join(', ')}; `
                + 'refusing to overwrite',
            );
        }
        const unrecorded = files.filter((name) => manifest.files[name] === undefined);
        if (unrecorded.length > 0) assertUnrecordedSafe(targetDir, label, unrecorded);
    }
    fs.mkdirSync(targetDir, { recursive: true });
    for (const name of files) {
        const target = path.join(targetDir, name);
        const backup = target + BACKUP_SUFFIX;
        const known = manifest.files[name];
        if (known === 'created') continue;
        if (known === 'backed-up') {
            // 必须是可用的普通文件：备份路径被换成目录或链接时 existsSync
            // 仍为真，跳过检查会让这次补丁成功、恢复时才失败。
            const problem = backupProblem(backup);
            if (problem === null) continue;
            // 清单说备份过、备份却不在：当前文件可能已经是补丁写进去的
            // 内容，再备份一次就会把 mock 地址当成原件。拒绝并要求重装副本。
            throw new Error(
                `manifest says ${target} was backed up but ${backup} is unusable (${problem}); `
                + 'refusing to overwrite it with a possibly mocked copy',
            );
        }
        let exists = false;
        try {
            exists = fs.statSync(target).isFile();
        } catch {
            exists = false;
        }
        if (!exists) {
            manifest.files[name] = 'created';
            continue;
        }
        // 排他创建：备份路径已存在就绝不覆盖。这是「原件只写一次」的最后
        // 一道保证——清单丢了、条目被删、内容标记又判断不出来时，这里仍然
        // 拒绝，唯一那份原件不会被 mock 内容顶掉。
        try {
            fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
        } catch (error) {
            if (error && error.code === 'EEXIST') {
                const problem = backupProblem(backup);
                throw new Error(
                    `${backup} already exists (${problem || 'existing file'}) but ${targetDir} has no `
                    + `record of it in ${MANIFEST_FILE}; refusing to overwrite a possible original`,
                );
            }
            throw error;
        }
        manifest.files[name] = 'backed-up';
    }
    writeManifest(targetDir, manifest);
    return manifest;
}

// 备份必须是补丁自己写下的普通文件：目录、缺失都拒绝；符号链接也拒绝
// ——链接可能指向另一份部署副本里已被打过补丁的文件，恢复时会把 loopback
// 内容拷回来还报成功。用 lstat 而不是 stat，链接不会被跟随。
function backupProblem(backup) {
    let stat = null;
    try {
        stat = fs.lstatSync(backup);
    } catch (error) {
        return (error && error.code) || 'stat error';
    }
    if (stat.isSymbolicLink()) return 'symbolic link';
    if (!stat.isFile()) return 'not a regular file';
    return null;
}

// 部署里的文件是否仍是补丁写下的内容。三态：
//   'patched'   —— 生产常量已不在，仍是 mock 内容；
//   'clean'     —— 生产常量都在、文件不存在，或该文件本就不含可判别的
//                  内容（补丁原样复制，永远是原件的样子）；
//   'unknown'   —— 读不了（权限/IO），无法判断。
// 调用方必须把 'unknown' 当阻塞：按「干净」处理会让恢复跳过它、随后删掉
// 备份，重新可读后 loopback 内容还留在部署里。
function fileState(targetDir, label, name) {
    const expected = (PRODUCTION_MARKERS[label] || {})[name];
    if (!expected) return 'clean';
    const file = path.join(targetDir, name);
    let content;
    try {
        content = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return 'clean';
        return 'unknown';
    }
    return expected.some((marker) => !content.includes(marker)) ? 'patched' : 'clean';
}

// 这一侧是否已彻底收尾：既无清单也无恢复标记，且没有备份残留。
function sideHasNoTrace(targetDir, files) {
    if (readManifest(targetDir).status === 'ok') return false;
    if (fs.existsSync(markerPath(targetDir))) return false;
    return files.every((name) => backupProblem(path.join(targetDir, name) + BACKUP_SUFFIX) !== null);
}

// 某一侧是否可按「已恢复完成」跳过。两种情形：
//   1. 本侧仍有恢复标记，且所有可判别的文件都已回到原件；
//   2. 另一侧仍留有补丁痕迹（清单/标记/备份），而本侧已无任何痕迹且文件
//      干净——这是「两侧都 commit 完、清标记时删了一半」的残留：本侧
//      确实早就收尾了。没有第 2 条时，删掉第一个 marker 后进程中断会让
//      重跑拒绝一侧既无清单又无标记的目录，永远清不掉另一侧的标记。
// 若两侧都无痕迹，调用方会走「没有可用清单」的拒绝分支——那才是
// 「从未打过补丁」该有的回答。
function sideAlreadyRestored(targetDir, label, files, other) {
    const clean = files.every((name) => fileState(targetDir, label, name) === 'clean');
    if (!clean) return false;
    if (fs.existsSync(markerPath(targetDir))) return true;
    if (readManifest(targetDir).status === 'ok') return false;
    if (!other) return false;
    return !sideHasNoTrace(other.targetDir, other.files);
}

// 按清单恢复：created → 删除补丁创建的文件；backed-up → 写回原件。
// 恢复前先校验两端清单都存在、每个文件都有有效条目、且每个 backed-up
// 条目的备份文件确实在——缺任何一份都整体拒绝，不先动一边、也不把
// 「备份丢了」或「条目漏了」报成恢复成功。
// 一端已经收尾（见 sideAlreadyRestored）时跳过该端，另一端照常还原。
function assertRestorable(entries) {
    for (const entry of entries) {
        const { targetDir, label, files } = entry;
        const other = entries.find((item) => item !== entry);
        if (sideAlreadyRestored(targetDir, label, files, other)) continue;
        const manifest = readManifest(targetDir);
        if (manifest.status !== 'ok') {
            throw new Error(
                `${targetDir} has no usable ${MANIFEST_FILE}; cannot tell patched files from originals. `
                + 'Reinstall the plugin copy or restore a backup before --restore',
            );
        }
        assertManifestEntries(manifest, files, targetDir);
        for (const name of files) {
            // created 条目下不许有备份文件：清单被改写过（backed-up → created）
            // 时不能既删掉部署文件、又连带销毁唯一原件。
            if (manifest.files[name] === 'created'
                && backupProblem(path.join(targetDir, name) + BACKUP_SUFFIX) === null) {
                throw new Error(
                    `${targetDir} has a backup for ${name} but the manifest calls it created; `
                    + 'refusing to delete both the deployment file and its original backup',
                );
            }
            if (manifest.files[name] !== 'backed-up') continue;
            const problem = backupProblem(path.join(targetDir, name) + BACKUP_SUFFIX);
            if (problem !== null) {
                throw new Error(
                    `unusable backup for ${path.join(targetDir, name)} (${problem}); refusing to report `
                    + 'a restore that would leave the deployment patched',
                );
            }
        }
    }
}

// 恢复进行中标记：恢复开始前给每个有清单的目录落下，两侧都写回、核对
// 完毕后由 commitRestore 删除。它是「这一侧已经收过尾」的唯一凭据——
// 从未打过补丁的部署同样没有清单，只凭无清单就放行会把「什么都没做」
// 报成恢复成功。
const RESTORE_MARKER = '.mock-patch-restoring';

function markerPath(targetDir) {
    return path.join(targetDir, RESTORE_MARKER);
}

// 恢复分两段：先给两端都写回/删除文件，全部成功后才消费备份与清单。
// 单段执行时中途失败（权限、占用、磁盘）会留下「前面已还原、备份已删、
// 后面还指着 loopback」的半截状态，重试也无从下手。
// 备份留到第二段才删，所以重跑 --restore 是幂等的：文件已是原件、清单
// 仍记 backed-up，同一步骤再执行一次即可。
// other：另一侧的 {targetDir, files}。预检与写回必须用同一判据，否则一侧
// 在预检时按「另一侧还有痕迹」被接受、到写回时又因缺少该上下文被拒。
function restoreFiles(targetDir, files, label, other) {
    if (sideAlreadyRestored(targetDir, label, files, other)) return;
    const manifest = readManifest(targetDir);
    if (manifest.status !== 'ok') {
        // 没有清单、也没有恢复标记：既分不清「从未打过补丁」与「恢复被
        // 中断」，也读不出哪些文件该还原。一律拒绝，不猜。
        throw new Error(
            `${targetDir} has no usable ${MANIFEST_FILE}; cannot tell patched files from originals. `
            + 'Reinstall the plugin copy or restore a backup before --restore',
        );
    }
    // 先写文件、成功之后才落恢复标记：标记的含义是「这一侧的文件已经
    // 全部还原」，写失败时不能预先认领。
    for (const name of files) {
        const kind = manifest.files[name];
        const target = path.join(targetDir, name);
        if (kind === 'created') {
            fs.rmSync(target, { force: true });
        } else if (kind === 'backed-up') {
            const backup = target + BACKUP_SUFFIX;
            const problem = backupProblem(backup);
            if (problem !== null) {
                throw new Error(`unusable backup for ${target} (${problem})`);
            }
            // 只写目标，不删备份。
            fs.copyFileSync(backup, target);
        }
    }
    fs.writeFileSync(markerPath(targetDir), '', 'utf8');
}

// 第二段：两端文件都写回之后，删除备份与清单。**不删恢复标记**——标记的
// 生命周期覆盖两侧：一侧 commit 完成、另一侧失败时，重跑必须仍能认出
// 前一側已收尾（它的清单此时已经没了）。两侧都 commit 完再统一清标记。
// 单个 unlink 失败不会留下「清单还在但备份已被删」的不可重试状态：先删
// 清单（「尚有未还原文件」的唯一凭据），再清备份——清理失败只是留下孤儿
// 备份，不影响正确性。
function commitRestore(targetDir, files) {
    fs.rmSync(manifestPath(targetDir), { force: true });
    for (const name of files) {
        fs.rmSync(path.join(targetDir, name) + BACKUP_SUFFIX, { force: true });
    }
}

function replaceOnce(source, from, to, label) {
    if (!source.includes(from)) throw new Error(`expected source pattern not found: ${label}`);
    return source.replace(from, to);
}

function patchServer(sourceDir, targetDir, baseInfo) {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const name of SERVER_FILES) {
        let content = fs.readFileSync(path.join(sourceDir, name), 'utf8');
        if (name === 'gateway-client.js') {
            content = replaceOnce(
                content,
                "const PORTAL_ORIGIN = 'https://gateway.apercus.ai';",
                `const PORTAL_ORIGIN = '${baseInfo.base}';`,
                'gateway-client PORTAL_ORIGIN',
            );
            content = replaceOnce(
                content,
                "const GATEWAY_HOST = 'gateway.apercus.ai';",
                `const GATEWAY_HOST = '${baseInfo.host}';`,
                'gateway-client GATEWAY_HOST',
            );
            content = replaceOnce(
                content,
                "if (parsed.protocol !== 'https:') return false;",
                "if (parsed.protocol !== 'http:') return false;",
                'gateway-client authorize protocol',
            );
            content = replaceOnce(
                content,
                "if (parsed.port !== '' && parsed.port !== '443') return false;",
                `if (parsed.port !== '' && parsed.port !== '${baseInfo.port}') return false;`,
                'gateway-client authorize port',
            );
        }
        if (name === 'core.js') {
            content = replaceOnce(
                content,
                "const DATA_ORIGIN = 'https://api.apercus.ai';",
                `const DATA_ORIGIN = '${baseInfo.base}';`,
                'core DATA_ORIGIN',
            );
        }
        if (name === 'secrets-binding.js') {
            // B3 的 Custom 来源闸按这个常量判定；不改会让 mock 基址写回被闸拒绝。
            content = replaceOnce(
                content,
                "const GATEWAY_CUSTOM_URL = 'https://api.apercus.ai/v1';",
                `const GATEWAY_CUSTOM_URL = '${baseInfo.base}/v1';`,
                'secrets-binding GATEWAY_CUSTOM_URL',
            );
        }
        fs.writeFileSync(path.join(targetDir, name), content, 'utf8');
    }
}

function patchUi(sourceDir, targetDir, baseInfo) {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const name of UI_FILES) {
        let content = fs.readFileSync(path.join(sourceDir, name), 'utf8');
        if (name === 'logic.mjs') {
            content = replaceOnce(
                content,
                "export const GATEWAY_HOST = 'gateway.apercus.ai';",
                `export const GATEWAY_HOST = '${baseInfo.host}';`,
                'ui GATEWAY_HOST',
            );
            // 模型接入路径用这两个常量写/判定 Custom URL；不 patch 的话 mock
            // 实例里 UI 会写生产基址、服务端按 mock 基址拒绝（apply-model 422）。
            content = replaceOnce(
                content,
                "export const GATEWAY_CUSTOM_BASE_URL = 'https://api.apercus.ai/v1';",
                `export const GATEWAY_CUSTOM_BASE_URL = '${baseInfo.base}/v1';`,
                'ui GATEWAY_CUSTOM_BASE_URL',
            );
            content = replaceOnce(
                content,
                "export const GATEWAY_DATA_HOST = 'api.apercus.ai';",
                `export const GATEWAY_DATA_HOST = '${baseInfo.host}';`,
                'ui GATEWAY_DATA_HOST',
            );
            content = replaceOnce(
                content,
                "if (parsed.protocol !== 'https:') return false;",
                "if (parsed.protocol !== 'http:') return false;",
                'ui authorize protocol',
            );
            content = replaceOnce(
                content,
                "if (parsed.port !== '' && parsed.port !== '443') return false;",
                `if (parsed.port !== '' && parsed.port !== '${baseInfo.port}') return false;`,
                'ui authorize port',
            );
        }
        fs.writeFileSync(path.join(targetDir, name), content, 'utf8');
    }
}

const args = parseArgs(process.argv.slice(2));
const serverTarget = assertDeployTarget(args.server, 'server');
const uiTarget = assertDeployTarget(args.ui, 'ui');
if (args.restore) {
    // 恢复同样先校验目标：指向 ST 根时绝不能拿插件文件去覆盖宿主。
    assertPluginLayout(serverTarget, 'server', SERVER_FILES, false, true);
    assertPluginLayout(uiTarget, 'ui', UI_FILES, false, true);
    // 两端都确认可恢复之后再动文件：一边先恢复、另一边报错会让重试因为
    // 那一边的清单已经消费掉而无法继续。
    const sides = {
        server: { targetDir: serverTarget, label: 'server', files: SERVER_FILES },
        ui: { targetDir: uiTarget, label: 'ui', files: UI_FILES },
    };
    assertRestorable([sides.server, sides.ui]);
    restoreFiles(sides.server.targetDir, sides.server.files, 'server', sides.ui);
    restoreFiles(sides.ui.targetDir, sides.ui.files, 'ui', sides.server);
    commitRestore(serverTarget, SERVER_FILES);
    commitRestore(uiTarget, UI_FILES);
    // 两侧都收尾完毕才清恢复标记：中途失败时它保住「这一侧已还原」的事实，
    // 重跑据此跳过，而不是因为清单已删就拒绝。
    fs.rmSync(markerPath(serverTarget), { force: true });
    fs.rmSync(markerPath(uiTarget), { force: true });
    console.log('restored deployment files from the patch manifest backups');
    process.exit(0);
}

const baseInfo = assertLocalBase(args.base);
// 顺序有意：先确认这是插件部署目录（防止覆盖宿主/别的扩展或拼错的路径），
// 再确认没有活凭据（防止把真实登录指向 loopback），最后才写。先做布局
// 校验也让「指错目录」这类更常见的问题报出准确原因，而不是被数据根
// 定位失败盖住。
assertPluginLayout(serverTarget, 'server', SERVER_FILES, true);
assertPluginLayout(uiTarget, 'ui', UI_FILES, true);
// 服务端插件是全局的：每个 handle 的绑定都要查，不能只看 --ui 那个。
const dataDirs = collectDataDirs(serverTarget, uiTarget, args.data);
assertNoLiveBinding(dataDirs);
backupFiles(serverTarget, SERVER_FILES, 'server');
backupFiles(uiTarget, UI_FILES, 'ui');
patchServer(SERVER_SOURCE, serverTarget, baseInfo);
patchUi(UI_SOURCE, uiTarget, baseInfo);
console.log(`patched TEST deployment for mock gateway ${baseInfo.base}`);
console.log(`originals are recorded in ${MANIFEST_FILE}; run --restore to put them back`);
