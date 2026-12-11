// Integration checks for the test-instance deployment patcher. The patcher
// must only touch real apercus-gateway deployment copies outside this repo,
// must refuse deployments that still hold live credentials, and must restore
// what it actually replaced (never a mocked file mistaken for the original).

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'tools', 'mock-gateway', 'patch-test-instance.mjs');
const REAL_CORE_ORIGIN = "const DATA_ORIGIN = 'https://api.apercus.ai';";
const MOCK_CORE_ORIGIN = "const DATA_ORIGIN = 'http://127.0.0.1:9100';";

function run(args) {
    return spawnSync(process.execPath, [SCRIPT, ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000,
    });
}

// 按 README 的形状搭一个最小 ST 测试实例：
//   <root>/plugins/apercus-gateway            （server 部署）
//   <root>/data/default-user/extensions/apercus-gateway  （UI 部署）
//   <root>/data/default-user/secrets.json     （ST 的用户级 secret）
function makeInstall() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-install-'));
    const serverDir = path.join(root, 'plugins', 'apercus-gateway');
    const uiDir = path.join(root, 'data', 'default-user', 'extensions', 'apercus-gateway');
    const dataDir = path.join(root, 'data', 'default-user');
    for (const dir of [serverDir, uiDir]) {
        fs.mkdirSync(dir, { recursive: true });
        for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
            'secrets-binding.js', 'package.json']) {
            fs.copyFileSync(path.join(ROOT, 'server', name), path.join(dir, name));
        }
    }
    for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
        fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(uiDir, name));
    }
    return { root, serverDir, uiDir, dataDir };
}

function argsFor(install, extra) {
    return ['--server', install.serverDir, '--ui', install.uiDir, ...(extra || [])];
}

test('patch-test-instance: localhost is canonicalized and restore returns real hosts', () => {
    const install = makeInstall();
    try {
        const patched = run(argsFor(install, ['--base', 'http://localhost:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        const gatewayClient = fs.readFileSync(path.join(install.serverDir, 'gateway-client.js'), 'utf8');
        assert.match(gatewayClient, /const PORTAL_ORIGIN = 'http:\/\/127\.0\.0\.1:9100';/);
        assert.match(gatewayClient, /const GATEWAY_HOST = '127\.0\.0\.1';/);
        const uiLogic = fs.readFileSync(path.join(install.uiDir, 'logic.mjs'), 'utf8');
        assert.match(uiLogic, /export const GATEWAY_HOST = '127\.0\.0\.1';/);
        // B3 模型接入：UI 写 Custom URL 与服务端来源闸都必须跟随 mock 基址。
        assert.match(uiLogic, /export const GATEWAY_CUSTOM_BASE_URL = 'http:\/\/127\.0\.0\.1:9100\/v1';/);
        assert.match(uiLogic, /export const GATEWAY_DATA_HOST = '127\.0\.0\.1';/);
        const secretsBinding = fs.readFileSync(path.join(install.serverDir, 'secrets-binding.js'), 'utf8');
        assert.match(secretsBinding, /const GATEWAY_CUSTOM_URL = 'http:\/\/127\.0\.0\.1:9100\/v1';/);
        // core 的 DATA_ORIGIN 决定派生 GATEWAY_CUSTOM_BASE_URL；漏改端口会让
        // apply-model 闸与 UI 写入的 mock URL 不一致。
        const patchedCore = fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8');
        assert.match(patchedCore, /const DATA_ORIGIN = 'http:\/\/127\.0\.0\.1:9100';/);

        const restored = run(['--restore', ...argsFor(install)]);
        assert.equal(restored.status, 0, restored.stderr);
        const restoredClient = fs.readFileSync(path.join(install.serverDir, 'gateway-client.js'), 'utf8');
        assert.match(restoredClient, /const PORTAL_ORIGIN = 'https:\/\/gateway\.apercus\.ai';/);
        assert.match(restoredClient, /const GATEWAY_HOST = 'gateway\.apercus\.ai';/);
        const restoredCore = fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8');
        assert.match(restoredCore, /const DATA_ORIGIN = 'https:\/\/api\.apercus\.ai';/);
        const restoredUiLogic = fs.readFileSync(path.join(install.uiDir, 'logic.mjs'), 'utf8');
        assert.match(restoredUiLogic, /export const GATEWAY_CUSTOM_BASE_URL = 'https:\/\/api\.apercus\.ai\/v1';/);
        const restoredSecrets = fs.readFileSync(path.join(install.serverDir, 'secrets-binding.js'), 'utf8');
        assert.match(restoredSecrets, /const GATEWAY_CUSTOM_URL = 'https:\/\/api\.apercus\.ai\/v1';/);
        // 清单与备份都清干净，第二次 --restore 不会去猜原始文件。
        assert.equal(fs.existsSync(path.join(install.serverDir, '.mock-patch-manifest.json')), false);
        assert.equal(fs.existsSync(path.join(install.uiDir, '.mock-patch-manifest.json')), false);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: refuses repository targets and non-loopback bases', () => {
    const repoServer = path.join(ROOT, 'server');
    const repoUi = path.join(ROOT, 'ui');
    const inside = run(['--server', repoServer, '--ui', repoUi, '--base', 'http://127.0.0.1:9100']);
    assert.notEqual(inside.status, 0);
    assert.match(inside.stderr, /must not point inside the repository/);
    const serverSource = fs.readFileSync(path.join(repoServer, 'core.js'), 'utf8');
    assert.match(serverSource, new RegExp(REAL_CORE_ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    const install = makeInstall();
    try {
        const external = run(argsFor(install, ['--base', 'http://example.com:9100']));
        assert.notEqual(external.status, 0);
        assert.match(external.stderr, /loopback/);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: refuses a target that is not a plugin deployment', () => {
    // 误把 ST 根目录当 --server：里面没有插件文件，旧脚本会直接覆盖 ST 自己的
    // package.json / index.js，且 --restore 也还原不了。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-guest-'));
    const uiDir = path.join(root, 'ui');
    try {
        fs.writeFileSync(path.join(root, 'package.json'), '{"name":"sillytavern"}\n');
        fs.writeFileSync(path.join(root, 'index.js'), '// ST server entry\n');
        const result = run(['--server', root, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /refusing to overwrite|not a apercus-gateway deployment/);
        assert.equal(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), '{"name":"sillytavern"}\n',
            '宿主文件不得被覆盖');
        assert.equal(fs.readFileSync(path.join(root, 'index.js'), 'utf8'), '// ST server entry\n');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('patch-test-instance: another ST extension is not accepted as the UI target', () => {
    // 别的扩展同样有 index.js + manifest.json；身份必须由本插件自己的标记确认。
    // 这里让另一个扩展的文件名与本插件完全一致（最坏情况），只有 manifest 内容不同。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-other-ext-'));
    const serverDir = path.join(root, 'plugins', 'apercus-gateway');
    const otherUi = path.join(root, 'data', 'default-user', 'extensions', 'other-ext');
    try {
        fs.mkdirSync(serverDir, { recursive: true });
        fs.mkdirSync(otherUi, { recursive: true });
        for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
            'secrets-binding.js', 'package.json']) {
            fs.copyFileSync(path.join(ROOT, 'server', name), path.join(serverDir, name));
        }
        for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
            fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(otherUi, name));
        }
        fs.writeFileSync(path.join(otherUi, 'manifest.json'),
            '{"display_name":"Other Extension","js":"index.js"}\n');
        const result = run(['--server', serverDir, '--ui', otherUi, '--base', 'http://127.0.0.1:9100']);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /not a[n]? apercus-gateway deployment/);
        assert.match(fs.readFileSync(path.join(otherUi, 'manifest.json'), 'utf8'), /Other Extension/,
            '别的扩展文件不得被覆盖');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('patch-test-instance: refuses an install whose user data holds a real binding', () => {
    // ST 把 secret 存在 <ST>/data/<handle>/secrets.json，不在插件目录里。
    const install = makeInstall();
    try {
        fs.writeFileSync(path.join(install.dataDir, 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'x', value: JSON.stringify({ version: 1, login_credential: 'live' }) }],
        }));
        const result = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /still holds a real apercus_gateway binding/);
        assert.match(fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8'), /api\.apercus\.ai/,
            '被拒绝时不得写入任何文件');
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: --restore refuses a target it cannot prove it patched', () => {
    // 没有清单（从未打过补丁）：恢复无从判断哪些文件被改过，拒绝而不是拿
    // 仓库副本覆盖用户安装。
    const install = makeInstall();
    try {
        const before = fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8');
        const result = run(['--restore', ...argsFor(install)]);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /no usable \.mock-patch-manifest\.json/);
        assert.equal(fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8'), before,
            '用户文件不得被覆盖');
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: a second patch does not back up already-mocked files', () => {
    // 连续打两次补丁：第二次不能把第一次写进去的 loopback 内容当“原件”备份，
    // 否则 --restore 之后仍然指向 mock。
    const install = makeInstall();
    try {
        const first = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(first.status, 0, first.stderr);
        const second = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(second.status, 0, second.stderr);

        const restored = run(['--restore', ...argsFor(install)]);
        assert.equal(restored.status, 0, restored.stderr);
        const core = fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8');
        assert.match(core, /const DATA_ORIGIN = 'https:\/\/api\.apercus\.ai';/);
        assert.equal(core.includes(MOCK_CORE_ORIGIN), false, '恢复后不得残留 mock 地址');
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: --restore brings back the customised original, not the repo copy', () => {
    // 部署副本被用户本地改过：--restore 必须写回那份原件。
    const install = makeInstall();
    try {
        const customCore = fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8')
            .replace(REAL_CORE_ORIGIN, `${REAL_CORE_ORIGIN}\n// LOCAL-CUSTOMIZATION`);
        fs.writeFileSync(path.join(install.serverDir, 'core.js'), customCore);

        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        const restored = run(['--restore', ...argsFor(install)]);
        assert.equal(restored.status, 0, restored.stderr);
        const after = fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8');
        assert.match(after, /LOCAL-CUSTOMIZATION/, '必须写回用户原件，而不是仓库副本');
        assert.equal(fs.existsSync(path.join(install.serverDir, 'core.js.mock-patch-backup')), false,
            '恢复后不留备份文件');
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});
test('patch-test-instance: a second handle with a live binding also blocks the patch', () => {
    // 服务端插件是全局的：--ui 指向一个干净的 handle 不够，另一个 handle
    // 仍有绑定，重启后它的 /status 探活就会把真实 Bearer 发到 loopback。
    const install = makeInstall();
    try {
        const otherHandle = path.join(install.root, 'data', 'second-user');
        fs.mkdirSync(otherHandle, { recursive: true });
        fs.writeFileSync(path.join(otherHandle, 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'y', value: JSON.stringify({ version: 1, login_credential: 'live-2' }) }],
        }));
        const result = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /second-user/);
        assert.match(result.stderr, /still holds a real apercus_gateway binding/);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: --restore refuses when a backup file is missing', () => {
    // 备份丢了却仍然「恢复成功」：已装客户端仍指向 loopback，而清单已删，
    // 用户再也没法用这个工具还原。
    const install = makeInstall();
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        fs.rmSync(path.join(install.serverDir, 'gateway-client.js.mock-patch-backup'));
        const result = run(['--restore', ...argsFor(install)]);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /unusable backup .*ENOENT|missing backup/);
        // 清单必须保留：修正问题后还能再恢复。
        assert.equal(fs.existsSync(path.join(install.serverDir, '.mock-patch-manifest.json')), true);
        assert.match(fs.readFileSync(path.join(install.serverDir, 'gateway-client.js'), 'utf8'),
            /127\.0\.0\.1:9100/, '未恢复成功前不得谎报已还原');
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: a mismatched --restore pair leaves both sides untouched', () => {
    // 打过补丁的 server + 从未打过补丁的 UI：必须在动文件之前整体失败，
    // 否则 server 的清单被消费掉，换成正确的 UI 再试也恢复不了。
    const install = makeInstall();
    const freshUi = path.join(install.root, 'data', 'default-user', 'extensions', 'fresh-copy');
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        fs.cpSync(install.uiDir, freshUi, { recursive: true });
        fs.rmSync(path.join(freshUi, '.mock-patch-manifest.json'), { force: true });

        const mismatched = run(['--restore', '--server', install.serverDir, '--ui', freshUi]);
        assert.notEqual(mismatched.status, 0);
        assert.equal(fs.existsSync(path.join(install.serverDir, '.mock-patch-manifest.json')), true,
            '失败时 server 清单不得被消费');
        assert.match(fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8'), /127\.0\.0\.1:9100/,
            '失败时 server 不得被部分恢复');

        const retry = run(['--restore', ...argsFor(install)]);
        assert.equal(retry.status, 0, retry.stderr);
        assert.match(fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8'), /api\.apercus\.ai/);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});
test('patch-test-instance: --data does not narrow the live-binding scan to one handle', () => {
    // 服务端插件对所有 handle 生效。--data 只能追加要检查的目录，不能替代
    // <ST>/data 下的全量扫描：缩成单一目录时，另一个 handle 的真实 Bearer
    // 会在重启后被探活发到 loopback。
    const install = makeInstall();
    try {
        const otherHandle = path.join(install.root, 'data', 'second-user');
        fs.mkdirSync(otherHandle, { recursive: true });
        fs.writeFileSync(path.join(otherHandle, 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'y', value: JSON.stringify({ version: 1, login_credential: 'live-2' }) }],
        }));
        const result = run(argsFor(install, ['--base', 'http://127.0.0.1:9100', '--data', install.dataDir]));
        assert.notEqual(result.status, 0, '指定一个干净 handle 不得跳过另一个有活绑定的 handle');
        assert.match(result.stderr, /second-user/);
        assert.match(fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8'), /api\.apercus\.ai/,
            '被拒绝时不得写入任何文件');
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: a secrets file it cannot read blocks the patch', () => {
    // 读不了 ≠ 没有绑定。patch 进程读不到、ST 服务进程读得到时，放行就会把
    // 那份真实凭据指向 loopback。这里用一个目录顶替 secrets.json 制造读错误
    // （ENOENT 才代表确实没有文件）。
    const install = makeInstall();
    try {
        fs.mkdirSync(path.join(install.dataDir, 'secrets.json'));
        const result = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /cannot read .*secrets\.json/);
        assert.match(result.stderr, /refusing to patch/);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: an apercus mention in metadata is not the plugin identity', () => {
    // 整个元数据文件里搜子串会把「author/description 提到 Apercus」的别的
    // 扩展当成部署目标并覆盖。身份只看标识字段（package name / manifest
    // display_name）。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-substring-'));
    const serverDir = path.join(root, 'plugins', 'apercus-gateway');
    const uiDir = path.join(root, 'data', 'default-user', 'extensions', 'other-ext');
    try {
        fs.mkdirSync(serverDir, { recursive: true });
        fs.mkdirSync(uiDir, { recursive: true });
        for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
            'secrets-binding.js', 'package.json']) {
            fs.copyFileSync(path.join(ROOT, 'server', name), path.join(serverDir, name));
        }
        for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
            fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(uiDir, name));
        }
        fs.writeFileSync(path.join(uiDir, 'manifest.json'),
            '{"display_name":"Other Extension","author":"built for Apercus users","js":"index.js"}\n');
        const result = run(['--server', serverDir, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /not a[n]? apercus-gateway deployment/);
        assert.match(fs.readFileSync(path.join(uiDir, 'manifest.json'), 'utf8'), /Other Extension/,
            '别的扩展文件不得被覆盖');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('patch-test-instance: a broken manifest never overwrites the surviving originals', () => {
    // 清单丢了/坏了、文件却已经是 mock 内容：再 patch 一次会把 mock 当原件
    // 备份，唯一可还原的原件就此丢失。
    const install = makeInstall();
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        fs.writeFileSync(path.join(install.serverDir, '.mock-patch-manifest.json'), '{ not json');
        const backupBefore = fs.readFileSync(path.join(install.serverDir, 'core.js.mock-patch-backup'), 'utf8');

        const repatch = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.notEqual(repatch.status, 0);
        assert.match(repatch.stderr, /cannot be read/);
        assert.equal(fs.readFileSync(path.join(install.serverDir, 'core.js.mock-patch-backup'), 'utf8'),
            backupBefore, '原件备份不得被 mock 内容覆盖');
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: --restore refuses a manifest that omits a patched file', () => {
    // 清单缺条目时恢复会静默跳过那个文件、删掉清单报成功，客户端仍指向
    // loopback 且再也无法用本工具还原。
    const install = makeInstall();
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        const manifestFile = path.join(install.serverDir, '.mock-patch-manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        delete manifest.files['gateway-client.js'];
        fs.writeFileSync(manifestFile, JSON.stringify(manifest));

        const restored = run(['--restore', ...argsFor(install)]);
        assert.notEqual(restored.status, 0);
        assert.match(restored.stderr, /incomplete .*no valid entry for gateway-client\.js/);
        assert.equal(fs.existsSync(manifestFile), true, '失败时清单必须保留');
        assert.match(fs.readFileSync(path.join(install.serverDir, 'gateway-client.js'), 'utf8'),
            /127\.0\.0\.1:9100/, '不得部分恢复后谎报成功');
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});
test('patch-test-instance: a manifest that lost one entry cannot re-back-up mocked files', () => {
    // 清单被截断（条目缺失而非取值非法）时，部署里的同名文件可能已是 mock
    // 内容。放行备份会把它当成原件覆盖唯一真备份，随后 --restore 还会成功。
    const install = makeInstall();
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        const backupBefore = fs.readFileSync(path.join(install.serverDir, 'core.js.mock-patch-backup'), 'utf8');
        assert.match(backupBefore, /api\.apercus\.ai/, '真备份里是生产常量');

        const manifestFile = path.join(install.serverDir, '.mock-patch-manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        delete manifest.files['core.js'];
        fs.writeFileSync(manifestFile, JSON.stringify(manifest));

        const repatch = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.notEqual(repatch.status, 0);
        assert.match(repatch.stderr, /production origin marker/);
        assert.match(fs.readFileSync(path.join(install.serverDir, 'core.js.mock-patch-backup'), 'utf8'),
            /api\.apercus\.ai/, '唯一真备份不得被 mock 内容覆盖');
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: --data pointing at a foreign data root expands its handles', () => {
    // 数据根不在 <ST>/data 的布局里：--data 给的是根，必须展开它下面的每个
    // handle，而不是只看根自己的 secrets.json（根上没有这个文件）。
    const install = makeInstall();
    const foreignRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-foreign-data-'));
    try {
        const liveHandle = path.join(foreignRoot, 'alice');
        fs.mkdirSync(liveHandle, { recursive: true });
        fs.writeFileSync(path.join(liveHandle, 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'z', value: JSON.stringify({ version: 1, login_credential: 'live-3' }) }],
        }));
        const result = run(argsFor(install, ['--base', 'http://127.0.0.1:9100', '--data', foreignRoot]));
        assert.notEqual(result.status, 0, '自定义数据根下的 handle 也必须检查');
        assert.match(result.stderr, /alice/);
        assert.match(result.stderr, /still holds a real apercus_gateway binding/);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
        fs.rmSync(foreignRoot, { recursive: true, force: true });
    }
});

test('patch-test-instance: a restore interrupted mid-way can be re-run', () => {
    // 恢复中途失败时备份与清单都还在，重跑必须能完成——否则会停在「server
    // 已还原、UI 还指着 loopback、清单已删」的不可恢复状态。
    const install = makeInstall();
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        // 用一个目录顶替 UI 侧某个备份：第一段在 UI 上失败，server 已经写回。
        const uiBackup = path.join(install.uiDir, 'logic.mjs.mock-patch-backup');
        fs.rmSync(uiBackup);
        fs.mkdirSync(uiBackup);

        const interrupted = run(['--restore', ...argsFor(install)]);
        assert.notEqual(interrupted.status, 0);
        assert.match(interrupted.stderr, /missing backup|not a regular file/);
        assert.equal(fs.existsSync(path.join(install.serverDir, '.mock-patch-manifest.json')), true,
            '清单必须保留，重试才有依据');
        assert.equal(fs.existsSync(path.join(install.uiDir, '.mock-patch-manifest.json')), true);

        // 修正后重跑：两端都必须还原。
        fs.rmSync(uiBackup, { recursive: true, force: true });
        fs.copyFileSync(path.join(ROOT, 'ui', 'logic.mjs'), uiBackup);
        const retry = run(['--restore', ...argsFor(install)]);
        assert.equal(retry.status, 0, retry.stderr);
        assert.match(fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8'), /api\.apercus\.ai/);
        assert.match(fs.readFileSync(path.join(install.uiDir, 'logic.mjs'), 'utf8'),
            /export const GATEWAY_HOST = 'gateway\.apercus\.ai';/);
        assert.equal(fs.existsSync(path.join(install.serverDir, '.mock-patch-manifest.json')), false);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});
test('patch-test-instance: a marker-less file with a lost manifest entry cannot be re-backed-up', () => {
    // server/index.js 补丁不改内容，没有可判别的生产常量。清单丢了它的条目
    // 时，内容检查无从判断，但备份路径已存在——排他创建必须拒绝，否则
    // 用户改过的原件会被 mock 副本顶掉。
    const install = makeInstall();
    try {
        const customIndex = `${fs.readFileSync(path.join(install.serverDir, 'index.js'), 'utf8')}\n// LOCAL-CUSTOMIZATION\n`;
        fs.writeFileSync(path.join(install.serverDir, 'index.js'), customIndex);
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);

        const manifestFile = path.join(install.serverDir, '.mock-patch-manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        delete manifest.files['index.js'];
        fs.writeFileSync(manifestFile, JSON.stringify(manifest));

        const repatch = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.notEqual(repatch.status, 0);
        assert.match(repatch.stderr, /already exists|refusing to overwrite/);
        assert.match(fs.readFileSync(path.join(install.serverDir, 'index.js.mock-patch-backup'), 'utf8'),
            /LOCAL-CUSTOMIZATION/, '用户原件不得被覆盖');

        // 补回条目后恢复仍应写回那份自定义原件。
        manifest.files['index.js'] = 'backed-up';
        fs.writeFileSync(manifestFile, JSON.stringify(manifest));
        const restored = run(['--restore', ...argsFor(install)]);
        assert.equal(restored.status, 0, restored.stderr);
        assert.match(fs.readFileSync(path.join(install.serverDir, 'index.js'), 'utf8'), /LOCAL-CUSTOMIZATION/);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: a fresh install into empty or absent directories still works', () => {
    // 布局检查允许空/不存在的目标（全新安装）。内容标记检查只在文件确实
    // 存在时才判，不能把首次安装挡下来。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-fresh-'));
    const serverDir = path.join(root, 'plugins', 'apercus-gateway');
    const uiDir = path.join(root, 'data', 'default-user', 'extensions', 'apercus-gateway');
    try {
        fs.mkdirSync(serverDir, { recursive: true }); // 空目录
        // uiDir 干脆不存在
        const result = run(['--server', serverDir, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
        assert.equal(result.status, 0, result.stderr);
        assert.match(fs.readFileSync(path.join(serverDir, 'core.js'), 'utf8'), /127\.0\.0\.1:9100/);
        assert.match(fs.readFileSync(path.join(uiDir, 'logic.mjs'), 'utf8'), /GATEWAY_HOST = '127\.0\.0\.1'/);
        // 全部记为 created：恢复即删除，不留“原件”。
        const manifest = JSON.parse(fs.readFileSync(path.join(serverDir, '.mock-patch-manifest.json'), 'utf8'));
        assert.equal(manifest.files['core.js'], 'created');
        const restored = run(['--restore', '--server', serverDir, '--ui', uiDir]);
        assert.equal(restored.status, 0, restored.stderr);
        assert.equal(fs.existsSync(path.join(serverDir, 'core.js')), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

function symlinkSupported() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-symlink-probe-'));
    try {
        const target = path.join(dir, 'target');
        fs.writeFileSync(target, 'x');
        fs.symlinkSync(target, path.join(dir, 'link'));
        return true;
    } catch {
        return false;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const SYMLINK_SUPPORTED = symlinkSupported();

test('patch-test-instance: a symlinked backup is refused instead of restoring loopback bytes', { skip: SYMLINK_SUPPORTED ? false : 'symlink creation is not permitted on this platform' }, () => {
    // 备份被换成指向另一份部署副本的链接：那份可能已被打过补丁，跟随复制
    // 会把 loopback 内容写回来还报成功。
    const install = makeInstall();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-other-copy-'));
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        // 另一份“原件”实际上是 mock 内容。
        const decoy = path.join(other, 'gateway-client.js');
        fs.copyFileSync(path.join(ROOT, 'tools', 'mock-gateway', 'README.md'), decoy);
        fs.writeFileSync(decoy, fs.readFileSync(path.join(install.serverDir, 'gateway-client.js'), 'utf8'));
        const backup = path.join(install.serverDir, 'gateway-client.js.mock-patch-backup');
        fs.rmSync(backup);
        fs.symlinkSync(decoy, backup);

        const restored = run(['--restore', ...argsFor(install)]);
        assert.notEqual(restored.status, 0);
        assert.match(restored.stderr, /symbolic link/);
        assert.match(fs.readFileSync(path.join(install.serverDir, 'gateway-client.js'), 'utf8'),
            /127\.0\.0\.1:9100/, '不得把链接目标的内容当原件写回');
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
        fs.rmSync(other, { recursive: true, force: true });
    }
});
test('patch-test-instance: a relocated per-user install checks sibling handles', () => {
    // <data>/alice/extensions/apercus-gateway 这种按用户布局，且 data 根不在
    // <ST>/data（推断不出安装根）：必须扫 alice 的兄弟目录，否则 bob 的活
    // 凭据会在重启后被探针发到 loopback。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-relocated-'));
    const stRoot = path.join(root, 'SillyTavern');
    const customData = path.join(root, 'custom-data');
    const serverDir = path.join(stRoot, 'plugins', 'apercus-gateway');
    const uiDir = path.join(customData, 'alice', 'extensions', 'apercus-gateway');
    try {
        fs.mkdirSync(serverDir, { recursive: true });
        fs.mkdirSync(uiDir, { recursive: true });
        for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
            'secrets-binding.js', 'package.json']) {
            fs.copyFileSync(path.join(ROOT, 'server', name), path.join(serverDir, name));
        }
        for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
            fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(uiDir, name));
        }
        fs.writeFileSync(path.join(customData, 'alice', 'secrets.json'), '{}');
        fs.mkdirSync(path.join(customData, 'bob'), { recursive: true });
        fs.writeFileSync(path.join(customData, 'bob', 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'b', value: JSON.stringify({ version: 1, login_credential: 'live-bob' }) }],
        }));

        const result = run(['--server', serverDir, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
        assert.notEqual(result.status, 0, '同级 handle 必须一起检查');
        assert.match(result.stderr, /bob/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('patch-test-instance: a created entry with a surviving backup refuses to restore', () => {
    // 清单被改写成 created（原本 backed-up）时，恢复会删掉部署文件，commit
    // 又删掉备份——原件与部署一起消失。必须在动用前拒绝。
    const install = makeInstall();
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        const manifestFile = path.join(install.serverDir, '.mock-patch-manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        manifest.files['core.js'] = 'created';
        fs.writeFileSync(manifestFile, JSON.stringify(manifest));

        const restored = run(['--restore', ...argsFor(install)]);
        assert.notEqual(restored.status, 0);
        assert.match(restored.stderr, /calls it created/);
        assert.equal(fs.existsSync(path.join(install.serverDir, 'core.js.mock-patch-backup')), true,
            '原件备份不得被一起删掉');
        assert.equal(fs.existsSync(path.join(install.serverDir, 'core.js')), true);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: a backup path occupied by a directory blocks a repatch', () => {
    // 清单记 backed-up、备份路径却成了目录：existSync 为真但不可用。补丁必须
    // 在这里拒绝，而不是写成功、等恢复时才失败。
    const install = makeInstall();
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        const backup = path.join(install.serverDir, 'gateway-client.js.mock-patch-backup');
        fs.rmSync(backup);
        fs.mkdirSync(backup);
        const repatch = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.notEqual(repatch.status, 0);
        assert.match(repatch.stderr, /unusable|not a regular file/);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});

test('patch-test-instance: an unreadable patched file does not count as restored', () => {
    // 恢复标记在、但某个该还原的文件因权限读不了：不能当“已收尾”跳过并删
    // 备份。这里用「把目标文件目录化」模拟不可读/不可写，要求整体拒绝。
    const install = makeInstall();
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        // 先制造“上一轮恢复已收尾”的样子：删清单、留标记。
        fs.rmSync(path.join(install.serverDir, '.mock-patch-manifest.json'));
        fs.writeFileSync(path.join(install.serverDir, '.mock-patch-restoring'), '');
        // core.js 仍是 mock 内容 → 不能被判成已恢复。
        const result = run(['--restore', ...argsFor(install)]);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /no usable .mock-patch-manifest|cannot tell patched/);
        assert.equal(fs.existsSync(path.join(install.serverDir, 'core.js.mock-patch-backup')), true,
            '未确认还原前不得删备份');
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});
test('patch-test-instance: a restore interrupted after one side committed can finish on retry', () => {
    // 恢复顺序是 server 写回 → ui 写回 → server commit → ui commit。
    // 模拟「server 已 commit、ui commit 前失败」：server 清单已删、只余恢复
    // 标记；ui 仍完整。重跑必须认出 server 已收尾、把 ui 收完，而不是整体拒绝。
    const install = makeInstall();
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);

        // 手动复现：server 侧文件已还原、清单与备份已删，标记留着；ui 未动。
        const serverBackup = fs.readdirSync(install.serverDir).filter((n) => n.endsWith('.mock-patch-backup'));
        for (const name of serverBackup) {
            fs.copyFileSync(path.join(install.serverDir, name), path.join(install.serverDir, name.replace('.mock-patch-backup', '')));
            fs.rmSync(path.join(install.serverDir, name));
        }
        fs.rmSync(path.join(install.serverDir, '.mock-patch-manifest.json'));
        fs.writeFileSync(path.join(install.serverDir, '.mock-patch-restoring'), '');

        const retry = run(['--restore', ...argsFor(install)]);
        assert.equal(retry.status, 0, retry.stderr);
        assert.match(fs.readFileSync(path.join(install.uiDir, 'logic.mjs'), 'utf8'),
            /export const GATEWAY_HOST = 'gateway\.apercus\.ai';/, 'UI 侧必须还原');
        assert.equal(fs.existsSync(path.join(install.serverDir, '.mock-patch-restoring')), false,
            '两侧都收尾后标记必须清干净');
        assert.equal(fs.existsSync(path.join(install.uiDir, '.mock-patch-restoring')), false);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});
test('patch-test-instance: --data naming one handle also scans its siblings', () => {
    // 只给一个干净 handle 不能替代同级扫描：旁边 handle 有活绑定时，重启后
    // 它的探活会把真实 Bearer 发到 loopback。
    const install = makeInstall();
    const foreignRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-sibling-data-'));
    try {
        const alice = path.join(foreignRoot, 'alice');
        const bob = path.join(foreignRoot, 'bob');
        fs.mkdirSync(alice, { recursive: true });
        fs.mkdirSync(bob, { recursive: true });
        fs.writeFileSync(path.join(alice, 'secrets.json'), '{}');
        fs.writeFileSync(path.join(bob, 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'b', value: JSON.stringify({ version: 1, login_credential: 'live-bob' }) }],
        }));
        const result = run(argsFor(install, ['--base', 'http://127.0.0.1:9100', '--data', alice]));
        assert.notEqual(result.status, 0, '同级 handle 必须一起检查');
        assert.match(result.stderr, /bob/);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
        fs.rmSync(foreignRoot, { recursive: true, force: true });
    }
});

test('patch-test-instance: a global UI install with no locatable data root is refused', () => {
    // <ST>/extensions（全局扩展）+ 数据目录被搬走：既推不出 <ST>/data，也给
    // 不出 UI 的兄弟 handle。此时一个 handle 都没查过，必须拒绝而不是按
    // 通过返回。
    // os.tmpdir() 本身可能被 ST 当成 data 根旁边的东西扫到，这里用独立的
    // 安装目录，确保 <ST>/data 真的不存在。
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-global-'));
    const root = path.join(base, 'install');
    const serverDir = path.join(root, 'plugins', 'apercus-gateway');
    const uiDir = path.join(root, 'extensions', 'apercus-gateway');
    try {
        for (const dir of [serverDir, uiDir]) {
            fs.mkdirSync(dir, { recursive: true });
            for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
                'secrets-binding.js', 'package.json']) {
                fs.copyFileSync(path.join(ROOT, 'server', name), path.join(dir, name));
            }
        }
        for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
            fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(uiDir, name));
        }
        const result = run(['--server', serverDir, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /cannot locate the SillyTavern data root/);
        assert.match(fs.readFileSync(path.join(serverDir, 'core.js'), 'utf8'), /api\.apercus\.ai/,
            '被拒绝时不得写入');
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
test('patch-test-instance: --data naming a never-signed-in handle still checks its siblings', () => {
    // 新建/未登录的 handle 没有 secrets.json。旧实现据「有没有这个文件」
    // 二选一，会把它当数据根、只扫它的子目录，漏掉旁边 bob 的活凭据。
    const install = makeInstall();
    const foreignRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-nosecrets-'));
    try {
        const alice = path.join(foreignRoot, 'alice');
        const bob = path.join(foreignRoot, 'bob');
        fs.mkdirSync(alice, { recursive: true });
        fs.mkdirSync(bob, { recursive: true });
        // alice 故意不建 secrets.json
        fs.writeFileSync(path.join(bob, 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'b', value: JSON.stringify({ version: 1, login_credential: 'live-bob' }) }],
        }));
        const denied = run(argsFor(install, ['--base', 'http://127.0.0.1:9100', '--data', alice]));
        assert.notEqual(denied.status, 0, '无 secrets.json 的 handle 也要扫兄弟');
        assert.match(denied.stderr, /bob/);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
        fs.rmSync(foreignRoot, { recursive: true, force: true });
    }
});

test('patch-test-instance: config.yaml dataRoot is scanned for live bindings', () => {
    // ST 允许把数据目录搬到别处（dataRoot）。全局 UI 布局下默认 <ST>/data
    // 可能是空的，真正的 handle 在配置指向的地方。
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-dataroot-'));
    const stRoot = path.join(base, 'install');
    const serverDir = path.join(stRoot, 'plugins', 'apercus-gateway');
    const uiDir = path.join(stRoot, 'extensions', 'apercus-gateway');
    const movedData = path.join(stRoot, 'data-extra');
    try {
        for (const dir of [serverDir, uiDir]) {
            fs.mkdirSync(dir, { recursive: true });
            for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
                'secrets-binding.js', 'package.json']) {
                fs.copyFileSync(path.join(ROOT, 'server', name), path.join(dir, name));
            }
        }
        for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
            fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(uiDir, name));
        }
        fs.writeFileSync(path.join(stRoot, 'config.yaml'), 'port: 8000\ndataRoot: ./data-extra\n');
        fs.mkdirSync(path.join(movedData, 'alice'), { recursive: true });
        fs.writeFileSync(path.join(movedData, 'alice', 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'm', value: JSON.stringify({ version: 1, login_credential: 'live-moved' }) }],
        }));

        const result = run(['--server', serverDir, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
        assert.notEqual(result.status, 0, 'config.yaml 指向的数据根必须被检查');
        assert.match(result.stderr, /alice/);
        assert.match(result.stderr, /still holds a real apercus_gateway binding/);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
test('patch-test-instance: a restore that stopped between the two marker deletions can finish', () => {
    // 两侧都 commit 完，只删掉了 server 的恢复标记就中断：server 已是
    // 「无清单、无标记、无备份」的干净原件，UI 仅剩 marker。
    // 预检靠「另一侧还有痕迹」接受 server；写回阶段必须用同一判据，
    // 否则重跑会在这里拒绝，UI 的 marker 永远清不掉。
    const install = makeInstall();
    try {
        const patched = run(argsFor(install, ['--base', 'http://127.0.0.1:9100']));
        assert.equal(patched.status, 0, patched.stderr);
        // 手工造出「两侧都已还原、只余 UI marker」的状态。
        for (const [dir, files] of [[install.serverDir, ['index.js', 'core.js', 'gateway-client.js',
            'binding-store.js', 'secrets-binding.js', 'package.json']], [install.uiDir, ['index.js',
            'logic.mjs', 'style.css', 'manifest.json']]]) {
            for (const name of files) {
                const backup = path.join(dir, name + '.mock-patch-backup');
                if (fs.existsSync(backup)) {
                    fs.copyFileSync(backup, path.join(dir, name));
                    fs.rmSync(backup);
                }
            }
            fs.rmSync(path.join(dir, '.mock-patch-manifest.json'), { force: true });
        }
        fs.writeFileSync(path.join(install.uiDir, '.mock-patch-restoring'), '');

        const retry = run(['--restore', ...argsFor(install)]);
        assert.equal(retry.status, 0, retry.stderr);
        assert.equal(fs.existsSync(path.join(install.uiDir, '.mock-patch-restoring')), false,
            '残留的恢复标记必须被清掉');
        assert.match(fs.readFileSync(path.join(install.serverDir, 'core.js'), 'utf8'), /api\.apercus\.ai/);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
    }
});
test('patch-test-instance: a quoted dataRoot with an inline comment still resolves', () => {
    // `dataRoot: "./data-extra" # relocated`：先脱引号再剥注释会把尾部引号
    // 留在路径里，真正的数据根被跳过，空 <ST>/data 顶上。
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-yaml-'));
    const stRoot = path.join(base, 'install');
    const serverDir = path.join(stRoot, 'plugins', 'apercus-gateway');
    const uiDir = path.join(stRoot, 'extensions', 'apercus-gateway');
    const movedData = path.join(stRoot, 'data-extra');
    try {
        for (const dir of [serverDir, uiDir]) {
            fs.mkdirSync(dir, { recursive: true });
            for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
                'secrets-binding.js', 'package.json']) {
                fs.copyFileSync(path.join(ROOT, 'server', name), path.join(dir, name));
            }
        }
        for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
            fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(uiDir, name));
        }
        fs.writeFileSync(path.join(stRoot, 'config.yaml'),
            'port: 8000\ndataRoot: "./data-extra" # relocated elsewhere\n');
        fs.mkdirSync(path.join(movedData, 'alice'), { recursive: true });
        fs.writeFileSync(path.join(movedData, 'alice', 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'm', value: JSON.stringify({ version: 1, login_credential: 'live-q' }) }],
        }));

        const result = run(['--server', serverDir, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
        assert.notEqual(result.status, 0, '带注释的 dataRoot 必须解析正确');
        assert.match(result.stderr, /alice/);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
test('patch-test-instance: an unquoted dataRoot containing # is not truncated', () => {
    // YAML 里未加引号的值中，只有行首或空白之后的 # 才是注释。
    // `./data#extra` 的 # 属于路径，不能被当成注释切掉。
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-hash-'));
    const stRoot = path.join(base, 'install');
    const serverDir = path.join(stRoot, 'plugins', 'apercus-gateway');
    const uiDir = path.join(stRoot, 'extensions', 'apercus-gateway');
    const hashData = path.join(stRoot, 'data#extra');
    try {
        for (const dir of [serverDir, uiDir]) {
            fs.mkdirSync(dir, { recursive: true });
            for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
                'secrets-binding.js', 'package.json']) {
                fs.copyFileSync(path.join(ROOT, 'server', name), path.join(dir, name));
            }
        }
        for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
            fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(uiDir, name));
        }
        fs.writeFileSync(path.join(stRoot, 'config.yaml'), 'dataRoot: ./data#extra\n');
        fs.mkdirSync(path.join(hashData, 'alice'), { recursive: true });
        fs.writeFileSync(path.join(hashData, 'alice', 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'h', value: JSON.stringify({ version: 1, login_credential: 'live-h' }) }],
        }));

        const result = run(['--server', serverDir, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
        assert.notEqual(result.status, 0, '未加引号路径里的 # 不得被当成注释');
        assert.match(result.stderr, /alice/);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('patch-test-instance: an unlistable sibling handle blocks the patch', () => {
    // 父目录可枚举、但某个兄弟 handle 自身不可进入：existsSync 会因为读不到
    // 而返回 false，把一份读不出的凭据当成不存在。这里用一个目录顶替
    // secrets.json 制造非 ENOENT 的读错误，要求整体拒绝。
    const install = makeInstall();
    const foreignRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-unlistable-'));
    try {
        const alice = path.join(foreignRoot, 'alice');
        const bob = path.join(foreignRoot, 'bob');
        fs.mkdirSync(alice, { recursive: true });
        fs.mkdirSync(path.join(bob, 'secrets.json'), { recursive: true });
        fs.writeFileSync(path.join(alice, 'secrets.json'), '{}');
        const result = run(argsFor(install, ['--base', 'http://127.0.0.1:9100', '--data', alice]));
        assert.notEqual(result.status, 0, '读不出凭据的 handle 必须阻塞');
        assert.match(result.stderr, /cannot read .*secrets\.json/);
    } finally {
        fs.rmSync(install.root, { recursive: true, force: true });
        fs.rmSync(foreignRoot, { recursive: true, force: true });
    }
});
test('patch-test-instance: an apostrophe in an unquoted dataRoot is not a quote', () => {
    // 未加引号的值里 ' 是普通字符。把它当开引号会让行内注释被算进路径，
    // 真正的数据根被跳过。
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-apos-'));
    const stRoot = path.join(base, 'install');
    const serverDir = path.join(stRoot, 'plugins', 'apercus-gateway');
    const uiDir = path.join(stRoot, 'extensions', 'apercus-gateway');
    const aposData = path.join(stRoot, "Bob's-data");
    try {
        for (const dir of [serverDir, uiDir]) {
            fs.mkdirSync(dir, { recursive: true });
            for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
                'secrets-binding.js', 'package.json']) {
                fs.copyFileSync(path.join(ROOT, 'server', name), path.join(dir, name));
            }
        }
        for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
            fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(uiDir, name));
        }
        fs.writeFileSync(path.join(stRoot, 'config.yaml'), "dataRoot: ./Bob's-data # relocated\n");
        fs.mkdirSync(path.join(aposData, 'alice'), { recursive: true });
        fs.writeFileSync(path.join(aposData, 'alice', 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'a', value: JSON.stringify({ version: 1, login_credential: 'live-a' }) }],
        }));

        const result = run(['--server', serverDir, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
        assert.notEqual(result.status, 0, '撇号不得被当成引号');
        assert.match(result.stderr, /alice/);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
test('patch-test-instance: a dataRoot form it cannot parse is refused, not guessed', () => {
    // YAML 单引号内的 '' 是转义（'.Bob''s-data'）。只认第一个 ' 当结尾会
    // 把路径截成 ./Bob，真正的数据根被跳过。这里要求：不猜，直接拒绝并
    // 提示用 --data。——猜错的代价是把活凭据指向 loopback。
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-yamlesc-'));
    const stRoot = path.join(base, 'install');
    const serverDir = path.join(stRoot, 'plugins', 'apercus-gateway');
    const uiDir = path.join(stRoot, 'extensions', 'apercus-gateway');
    const realData = path.join(stRoot, "Bob's-data");
    try {
        for (const dir of [serverDir, uiDir]) {
            fs.mkdirSync(dir, { recursive: true });
            for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
                'secrets-binding.js', 'package.json']) {
                fs.copyFileSync(path.join(ROOT, 'server', name), path.join(dir, name));
            }
        }
        for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
            fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(uiDir, name));
        }
        fs.writeFileSync(path.join(stRoot, 'config.yaml'), "dataRoot: './Bob''s-data'\n");
        fs.mkdirSync(path.join(realData, 'alice'), { recursive: true });
        fs.writeFileSync(path.join(realData, 'alice', 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'e', value: JSON.stringify({ version: 1, login_credential: 'live-e' }) }],
        }));

        const refused = run(['--server', serverDir, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
        assert.notEqual(refused.status, 0);
        assert.match(refused.stderr, /cannot parse the dataRoot value/);
        assert.match(refused.stderr, /--data/);

        // 显式给出数据根仍要能查：把无法解析的那行改掉（用户的正常修复
        // 路径之一），再传 --data，活凭据必须被识别。
        fs.writeFileSync(path.join(stRoot, 'config.yaml'), 'dataRoot: ./data\n');
        const withData = run(['--server', serverDir, '--ui', uiDir,
            '--base', 'http://127.0.0.1:9100', '--data', realData]);
        assert.notEqual(withData.status, 0);
        assert.match(withData.stderr, /alice/);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
test('patch-test-instance: YAML indicator forms for dataRoot are refused, plain paths still work', () => {
    // 块标量/锚点/别名/流式集合等不是单个路径标量。若不显式识别，`|` 会被
    // 当成一个叫 "|" 的目录，落到「数据根不存在」路径上，空默认目录补位。
    const forms = [
        'dataRoot: |',
        'dataRoot: >',
        'dataRoot: &root ./data-extra',
        'dataRoot: *root',
        'dataRoot: [./data-extra]',
        'dataRoot: {a: b}',
        'dataRoot: !custom ./data-extra',
    ];
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mock-indicators-'));
    try {
        for (const line of forms) {
            const stRoot = fs.mkdtempSync(path.join(base, 'st-'));
            const serverDir = path.join(stRoot, 'plugins', 'apercus-gateway');
            const uiDir = path.join(stRoot, 'extensions', 'apercus-gateway');
            for (const dir of [serverDir, uiDir]) {
                fs.mkdirSync(dir, { recursive: true });
                for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
                    'secrets-binding.js', 'package.json']) {
                    fs.copyFileSync(path.join(ROOT, 'server', name), path.join(dir, name));
                }
            }
            for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
                fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(uiDir, name));
            }
            fs.writeFileSync(path.join(stRoot, 'config.yaml'), line + '\n');
            const handle = path.join(stRoot, 'data-extra', 'alice');
            fs.mkdirSync(handle, { recursive: true });
            fs.writeFileSync(path.join(handle, 'secrets.json'), JSON.stringify({
                apercus_gateway: [{ id: 'i', value: JSON.stringify({ version: 1, login_credential: 'live-i' }) }],
            }));
            fs.mkdirSync(path.join(stRoot, 'data'), { recursive: true });
            const result = run(['--server', serverDir, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
            assert.notEqual(result.status, 0, `${line} 必须拒绝`);
            assert.match(result.stderr, /cannot parse the dataRoot value/, `${line} 必须报不可解析`);
        }

        // 普通路径仍能查出活凭据（对照组，证明拒绝不是一刀切）。
        const stRoot = fs.mkdtempSync(path.join(base, 'st-ok-'));
        const serverDir = path.join(stRoot, 'plugins', 'apercus-gateway');
        const uiDir = path.join(stRoot, 'extensions', 'apercus-gateway');
        for (const dir of [serverDir, uiDir]) {
            fs.mkdirSync(dir, { recursive: true });
            for (const name of ['index.js', 'core.js', 'gateway-client.js', 'binding-store.js',
                'secrets-binding.js', 'package.json']) {
                fs.copyFileSync(path.join(ROOT, 'server', name), path.join(dir, name));
            }
        }
        for (const name of ['index.js', 'logic.mjs', 'style.css', 'manifest.json']) {
            fs.copyFileSync(path.join(ROOT, 'ui', name), path.join(uiDir, name));
        }
        fs.writeFileSync(path.join(stRoot, 'config.yaml'), 'dataRoot: ./data-extra\n');
        const handle = path.join(stRoot, 'data-extra', 'alice');
        fs.mkdirSync(handle, { recursive: true });
        fs.writeFileSync(path.join(handle, 'secrets.json'), JSON.stringify({
            apercus_gateway: [{ id: 'o', value: JSON.stringify({ version: 1, login_credential: 'live-o' }) }],
        }));
        const ok = run(['--server', serverDir, '--ui', uiDir, '--base', 'http://127.0.0.1:9100']);
        assert.notEqual(ok.status, 0);
        assert.match(ok.stderr, /still holds a real apercus_gateway binding/);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
