'use strict';

// POST /memory/metadata（api.md plugin-3.7）行为锁定：
// 鉴权顺序、同源、独立 60 次/分/root 限流、严格请求体、canonical 标识符与
// 路径穿越 / symlink 拒绝、JSONL header 原始字节保留、integrity / 引导规则、
// root 串行、同 fd 指纹基线、O_EXCL 临时文件、rename 前复核与失败保留原文件。
// 测试使用本机临时目录与假绑定（不访问网关），不代表实机验收。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCore } = require('../server/core.js');
const {
    createChatMetadataStore,
    isCanonicalIdentifier,
    containsForbiddenProtoKey,
} = require('../server/chat-metadata-store.js');

const MESSAGES = {
    forbidden: '未登录或会话无效。',
    origin: '跨源写请求被拒绝。',
    host: '请求 Host 不在允许列表。',
    rateLimited: '请求过于频繁，请稍后重试。',
    invalid: '请求体仅接受 target、expectedIntegrity、initialize、patch 四个字段，且字段与目标标识须合法。',
    chatNotFound: '目标聊天不存在。',
    conflict: '聊天记忆 metadata 与磁盘不一致，本次写入未应用。',
    writeFailed: '聊天记忆 metadata 写入失败，原文件已保留。',
};

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const SENTINELS = [
    'SECRET_PATCH_MARKER_8f2c',
    'SECRET_OLD_SLUG_71aa',
    'SECRET_PATH_MARKER_5d9e',
];

function makeRes() {
    const headers = {};
    return {
        statusCode: 200,
        headers,
        body: '',
        setHeader(name, value) {
            headers[name.toLowerCase()] = value;
        },
        end(value) {
            this.body = value || '';
        },
    };
}

async function call(handler, req) {
    const res = makeRes();
    await handler(req, res);
    return {
        statusCode: res.statusCode,
        headers: res.headers,
        body: res.body,
        json: () => JSON.parse(res.body),
    };
}

function makeBase(t) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'apercus-meta-test-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    return base;
}

function createUserDirs(t, base, name) {
    const root = path.join(base, name || 'user');
    const chats = path.join(root, 'chats');
    const groupChats = path.join(root, 'group chats');
    fs.mkdirSync(chats, { recursive: true });
    fs.mkdirSync(groupChats, { recursive: true });
    return {
        root,
        chats,
        groupChats,
        directories: { root, chats, groupChats },
    };
}

function makeFixture(t) {
    const base = makeBase(t);
    const fx = createUserDirs(t, base, 'user');
    fx.base = base;
    return fx;
}

function targetPath(fx, target) {
    if (target.kind === 'single') {
        return path.join(fx.chats, target.avatarUrl.slice(0, -4), `${target.chatId}.jsonl`);
    }
    return path.join(fx.groupChats, `${target.chatId}.jsonl`);
}

function writeTarget(fx, target, bytes) {
    const file = targetPath(fx, target);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return file;
}

function readTarget(fx, target) {
    return fs.readFileSync(targetPath(fx, target));
}

function makeRawFile(header, options) {
    const o = options || {};
    const headerText = typeof header === 'string' ? header : JSON.stringify(header);
    const bom = o.bom ? BOM : Buffer.alloc(0);
    const newline = o.newline === undefined ? '\n' : o.newline;
    const rest = o.rest === undefined
        ? Buffer.alloc(0)
        : (Buffer.isBuffer(o.rest) ? o.rest : Buffer.from(o.rest, 'utf8'));
    return Buffer.concat([bom, Buffer.from(headerText, 'utf8'), Buffer.from(newline, 'utf8'), rest]);
}

function parseHeaderBytes(bytes) {
    let start = 0;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        start = 3;
    }
    const lf = bytes.indexOf(0x0a, start);
    let end;
    if (lf === -1) end = bytes.length;
    else if (lf > start && bytes[lf - 1] === 0x0d) end = lf - 1;
    else end = lf;
    return JSON.parse(bytes.subarray(start, end).toString('utf8'));
}

function requestBody(overrides) {
    const body = {
        target: { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' },
        expectedIntegrity: 'integrity-1',
        initialize: false,
        patch: { apercus_memory: { schema: 1, entries: [{ id: '1-1' }] } },
    };
    if (overrides) {
        for (const key of Object.keys(overrides)) body[key] = overrides[key];
    }
    return body;
}

function makeClient(options) {
    const o = options || {};
    const calls = { readBinding: 0, fetch: 0 };
    const core = createCore({
        readBinding: async () => {
            calls.readBinding += 1;
            return null;
        },
        fetchImpl: async () => {
            calls.fetch += 1;
            throw new Error('unexpected fetch');
        },
        now: o.now || (() => 1000),
        memoryMetadataRateLimitPerMinute: o.rateLimitPerMinute,
        chatMetadataStore: o.chatMetadataStore,
    });
    return { core, calls };
}

async function postMetadata(fx, core, body, overrides) {
    const extra = overrides || {};
    const req = {
        method: 'POST',
        url: '/api/plugins/apercus-gateway/memory/metadata',
        headers: {
            host: 'localhost:8000',
            origin: 'http://localhost:8000',
            ...(extra.headers || {}),
        },
        user: 'user' in extra ? extra.user : { directories: extra.directories || fx.directories },
        body: 'body' in extra ? extra.body : body,
    };
    return call(core.handlers.memoryMetadata, req);
}

// 按事件循环轮次等待条件成立。固定毫秒的 sleep 在机器繁忙时不够用，
// 会让断言跑在请求抵达 store 之前。
async function waitFor(predicate, label) {
    for (let index = 0; index < 500; index += 1) {
        if (predicate()) return;
        await new Promise((resolve) => setImmediate(resolve));
    }
    assert.fail(`等待超时：${label || '条件未满足'}`);
}

function assertNoStoreAndJson(res) {
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
}

function assertFixedError(res, status, code, message, sentinels) {
    assert.equal(res.statusCode, status);
    assertNoStoreAndJson(res);
    const payload = res.json();
    assert.deepEqual(Object.keys(payload), ['error']);
    assert.deepEqual(Object.keys(payload.error), ['code', 'message']);
    assert.equal(payload.error.code, code);
    assert.equal(payload.error.message, message);
    const wire = res.body;
    for (const value of sentinels || SENTINELS) {
        if (typeof value === 'string' && value.length > 0) {
            assert.equal(wire.includes(value), false, `response leaked ${value}`);
        }
    }
}

function assertSuccess(res) {
    assert.equal(res.statusCode, 200);
    assertNoStoreAndJson(res);
    const payload = res.json();
    assert.deepEqual(Object.keys(payload), ['ok', 'integrity']);
    assert.equal(payload.ok, true);
    assert.match(payload.integrity, UUID_V4);
    return payload.integrity;
}

function listTempFiles(dir) {
    const found = [];
    if (!fs.existsSync(dir)) return found;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.name.startsWith('.apercus-metadata-') && entry.name.endsWith('.tmp')) {
            found.push(full);
        }
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
            found.push(...listTempFiles(full));
        }
    }
    return found;
}

function assertNoTempFiles(fx) {
    assert.deepEqual(listTempFiles(fx.base), []);
}

function createDirLink(target, linkPath) {
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function wrapFs(overrides) {
    const base = {
        open: (...args) => fs.promises.open(...args),
        lstat: (...args) => fs.promises.lstat(...args),
        realpath: (...args) => fs.promises.realpath(...args),
        rename: (...args) => fs.promises.rename(...args),
        unlink: (...args) => fs.promises.unlink(...args),
    };
    return { ...base, ...(overrides || {}) };
}

test('route registration mounts POST /memory/metadata', () => {
    const { core } = makeClient();
    const posts = [];
    const gets = [];
    core.registerRoutes({
        get(route, handler) { gets.push([route, handler]); },
        post(route, handler) { posts.push([route, handler]); },
    });
    const entry = posts.find(([route]) => route === '/memory/metadata');
    assert.ok(entry);
    assert.equal(typeof entry[1], 'function');
    assert.equal(gets.some(([route]) => route === '/memory/metadata'), false);
});

test('auth order: Host -> user -> directories -> same-origin; no gateway binding required', async (t) => {
    const fx = makeFixture(t);
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
    const original = makeRawFile({
        user_name: 'alice',
        chat_metadata: { integrity: 'integrity-1', other: 'keep' },
    }, { rest: '{"mes":"m"}\n' });
    writeTarget(fx, target, original);
    const { core, calls } = makeClient();

    const badHost = await postMetadata(fx, core, requestBody(), {
        headers: { host: 'evil.example', origin: 'http://evil.example' },
        user: undefined,
    });
    assertFixedError(badHost, 403, 'host_not_allowed', MESSAGES.host);

    const missingUser = await postMetadata(fx, core, requestBody(), { user: undefined });
    assertFixedError(missingUser, 401, 'unauthorized', MESSAGES.forbidden);

    for (const user of [
        {},
        { directories: {} },
        { directories: { root: '' } },
        { directories: { root: 'relative/root' } },
    ]) {
        const result = await postMetadata(fx, core, requestBody(), { user });
        assertFixedError(result, 403, 'forbidden', MESSAGES.forbidden);
    }

    const badOrigin = await postMetadata(fx, core, requestBody(), {
        headers: { origin: 'https://evil.example' },
    });
    assertFixedError(badOrigin, 403, 'origin_forbidden', MESSAGES.origin);

    const noOrigin = await postMetadata(fx, core, requestBody(), {
        headers: { origin: undefined },
    });
    assertFixedError(noOrigin, 403, 'origin_forbidden', MESSAGES.origin);

    // directories 先于同源：目录非法时即使跨源也报 forbidden。
    const bothBad = await postMetadata(fx, core, requestBody(), {
        user: { directories: { root: '' } },
        headers: { origin: 'https://evil.example' },
    });
    assertFixedError(bothBad, 403, 'forbidden', MESSAGES.forbidden);

    // Sec-Fetch-Site: same-origin 直接放行，无需 Origin；不需要网关绑定。
    const sameOrigin = await postMetadata(fx, core, requestBody(), {
        headers: { origin: undefined, 'sec-fetch-site': 'same-origin' },
    });
    const integrity = assertSuccess(sameOrigin);
    assert.match(integrity, UUID_V4);
    assert.equal(calls.readBinding, 0);
    assert.equal(calls.fetch, 0);
    const after = parseHeaderBytes(fs.readFileSync(targetPath(fx, target)));
    assert.equal(after.chat_metadata.integrity, integrity);
    assert.equal(after.chat_metadata.other, 'keep');
    assertNoTempFiles(fx);
});

test('directory precheck: root/chats/groupChats must be valid before origin, rate limit and body', async (t) => {
    const fx = makeFixture(t);
    const { core } = makeClient();
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
    const file = writeTarget(fx, target, makeRawFile({
        chat_metadata: { integrity: 'keep', keep: 'yes' },
    }, { rest: '{"mes":"original"}\n' }));
    const original = fs.readFileSync(file);
    const validBody = requestBody({
        expectedIntegrity: 'keep',
        patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
    });

    const outside = createUserDirs(t, fx.base, 'outside-user');
    const missingChats = createUserDirs(t, fx.base, 'missing-chats');
    fs.rmdirSync(missingChats.chats);
    const missingGroupChats = createUserDirs(t, fx.base, 'missing-group-chats');
    fs.rmdirSync(missingGroupChats.groupChats);
    const rootFile = path.join(fx.base, 'root-is-file');
    fs.writeFileSync(rootFile, 'not a directory');

    const badDirectoryCases = [
        ['missing-chats-property', { root: fx.root, groupChats: fx.groupChats }],
        ['missing-groupChats-property', { root: fx.root, chats: fx.chats }],
        ['relative-chats', { root: fx.root, chats: 'chats', groupChats: fx.groupChats }],
        ['relative-groupChats', { root: fx.root, chats: fx.chats, groupChats: 'group chats' }],
        ['chats-outside-root', { root: fx.root, chats: outside.chats, groupChats: fx.groupChats }],
        ['groupChats-outside-root', { root: fx.root, chats: fx.chats, groupChats: outside.groupChats }],
        ['root-missing-on-disk', {
            root: path.join(fx.base, 'no-such-root'),
            chats: fx.chats,
            groupChats: fx.groupChats,
        }],
        ['root-not-directory', {
            root: rootFile,
            chats: fx.chats,
            groupChats: fx.groupChats,
        }],
        ['chats-missing-on-disk', missingChats.directories],
        ['groupChats-missing-on-disk', missingGroupChats.directories],
    ];
    for (const [name, directories] of badDirectoryCases) {
        const result = await postMetadata(fx, core, validBody, { directories });
        assertFixedError(result, 403, 'forbidden', MESSAGES.forbidden, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), original, name);
    }

    // 目录无效时先于同源校验（不是 origin_forbidden）与 body 校验（不是 422）。
    for (const directories of [
        { root: fx.root, groupChats: fx.groupChats },
        missingChats.directories,
    ]) {
        const badOriginAndBody = await postMetadata(fx, core, '{broken', {
            directories,
            headers: { origin: 'https://evil.example' },
        });
        assertFixedError(badOriginAndBody, 403, 'forbidden', MESSAGES.forbidden, SENTINELS);

        const badBodyOnly = await postMetadata(fx, core, '{broken', { directories });
        assertFixedError(badBodyOnly, 403, 'forbidden', MESSAGES.forbidden, SENTINELS);
    }

    // 目录有效时仍按严格同源 / 422 顺序；single 也要求 groupChats 有效。
    const validThenBadOrigin = await postMetadata(fx, core, validBody, {
        headers: { origin: 'https://evil.example' },
    });
    assertFixedError(validThenBadOrigin, 403, 'origin_forbidden', MESSAGES.origin);

    const validThenBadBody = await postMetadata(fx, core, '{broken');
    assertFixedError(validThenBadBody, 422, 'invalid_request', MESSAGES.invalid);

    // 目录前置校验先于限流：目录无效的请求不消耗 60/min 桶。
    const { core: tightCore } = makeClient({ rateLimitPerMinute: 1 });
    const precheckFail = await postMetadata(fx, tightCore, validBody, {
        directories: { root: fx.root, groupChats: fx.groupChats },
    });
    assertFixedError(precheckFail, 403, 'forbidden', MESSAGES.forbidden);
    const afterPrecheck = await postMetadata(fx, tightCore, '{broken');
    assertFixedError(afterPrecheck, 422, 'invalid_request', MESSAGES.invalid);
    const limited = await postMetadata(fx, tightCore, '{broken');
    assertFixedError(limited, 429, 'rate_limited', MESSAGES.rateLimited);

    assert.deepEqual(fs.readFileSync(file), original);
    assertNoTempFiles(fx);
});

test('relative ST directories resolve against server cwd (ST 1.19.1 ./data)', async (t) => {
    const base = fs.mkdtempSync(path.join(process.cwd(), '.apercus-meta-relative-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const fx = createUserDirs(t, base, 'user');
    fx.base = base;
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
    writeTarget(fx, target, makeRawFile({
        chat_metadata: { integrity: 'integrity-1' },
    }));
    const directories = {
        root: path.relative(process.cwd(), fx.root),
        chats: path.relative(process.cwd(), fx.chats),
        groupChats: path.relative(process.cwd(), fx.groupChats),
    };
    assert.equal(path.isAbsolute(directories.root), false);
    assert.equal(path.isAbsolute(directories.chats), false);
    assert.equal(path.isAbsolute(directories.groupChats), false);
    const { core } = makeClient();
    const result = await postMetadata(fx, core, requestBody(), { directories });
    const integrity = assertSuccess(result);
    const after = parseHeaderBytes(readTarget(fx, target));
    assert.equal(after.chat_metadata.integrity, integrity);
    assert.deepEqual(after.chat_metadata.apercus_memory, requestBody().patch.apercus_memory);
    assertNoTempFiles(fx);
});

test('single success: strict namespace replacement, other header fields kept, LF and message bytes preserved', async (t) => {
    const fx = makeFixture(t);
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
    const rest = Buffer.from('{"mes":"hello"}\n{"mes":"世界"}\n', 'utf8');
    const header = {
        user_name: 'alice',
        character_name: 'Alice',
        chat_metadata: {
            integrity: 'integrity-1',
            custom_field: { keep: true },
            apercus_memory: { old_only: 'must disappear', nested: { a: 1 } },
            apercus_state: { schema: 1, blocks: { c1: { name: 'x' } } },
        },
    };
    const file = writeTarget(fx, target, makeRawFile(header, { rest }));
    const before = fs.readFileSync(file);
    const { core, calls } = makeClient();

    const patch = {
        apercus_memory: {
            schema: 1,
            entries: [{ id: '1-1', constructor: { deep: true }, prototype: 'ok' }],
            ext: { constructor: { marker: 'SECRET_PATCH_MARKER_8f2c' }, prototype: ['x'] },
        },
    };
    const result = await postMetadata(fx, core, requestBody({
        expectedIntegrity: 'integrity-1',
        patch,
    }), { headers: { 'sec-fetch-site': 'same-origin', origin: undefined } });
    const integrity = assertSuccess(result);
    assert.equal(calls.readBinding, 0);
    assert.equal(calls.fetch, 0);
    assert.notEqual(integrity, 'integrity-1');
    assert.match(integrity, UUID_V4);

    const after = fs.readFileSync(file);
    const afterHeader = parseHeaderBytes(after);
    assert.equal(afterHeader.user_name, 'alice');
    assert.equal(afterHeader.character_name, 'Alice');
    assert.deepEqual(afterHeader.chat_metadata, {
        integrity,
        custom_field: { keep: true },
        apercus_memory: patch.apercus_memory,
        apercus_state: { schema: 1, blocks: { c1: { name: 'x' } } },
    });
    assert.equal(afterHeader.chat_metadata.apercus_memory.old_only, undefined);
    assert.equal(afterHeader.chat_metadata.apercus_memory.entries[0].constructor.deep, true);
    assert.equal(afterHeader.chat_metadata.apercus_memory.entries[0].prototype, 'ok');

    // 原换行风格 LF 与后续消息字节逐字节保留。
    const headerEnd = after.indexOf(0x0a);
    assert.notEqual(headerEnd, -1);
    assert.notEqual(after[headerEnd - 1], 0x0d);
    assert.deepEqual(after.subarray(headerEnd + 1), rest);
    assert.notEqual(before.length, after.length);
    assertNoTempFiles(fx);

    // patch 支持同时替换两个命名空间，且空对象 patch 值可清空命名空间。
    const second = await postMetadata(fx, core, requestBody({
        expectedIntegrity: integrity,
        patch: { apercus_memory: {}, apercus_state: { blocks: {} } },
    }));
    const secondIntegrity = assertSuccess(second);
    const third = parseHeaderBytes(fs.readFileSync(file));
    assert.equal(third.chat_metadata.integrity, secondIntegrity);
    assert.deepEqual(third.chat_metadata.apercus_memory, {});
    assert.deepEqual(third.chat_metadata.apercus_state, { blocks: {} });
    assert.deepEqual(third.chat_metadata.custom_field, { keep: true });
});

test('group path, single exact one .png suffix, BOM + CRLF and header-without-newline preservation', async (t) => {
    const fx = makeFixture(t);
    const { core } = makeClient();

    // group：directories.groupChats/<chatId>.jsonl
    const groupTarget = { kind: 'group', chatId: 'group-1' };
    const groupHeader = {
        group_name: 'G',
        chat_metadata: { integrity: 'g-1', keep: 'yes' },
    };
    const groupRest = '{"mes":"group message"}\r\n';
    const groupFile = writeTarget(fx, groupTarget, makeRawFile(groupHeader, { rest: groupRest }));
    const groupRes = await postMetadata(fx, core, requestBody({
        target: groupTarget,
        expectedIntegrity: 'g-1',
        patch: { apercus_state: { blocks: { a: 1 } } },
    }));
    const groupIntegrity = assertSuccess(groupRes);
    const groupAfter = fs.readFileSync(groupFile);
    const groupAfterHeader = parseHeaderBytes(groupAfter);
    assert.equal(groupAfterHeader.group_name, 'G');
    assert.equal(groupAfterHeader.chat_metadata.integrity, groupIntegrity);
    assert.equal(groupAfterHeader.chat_metadata.keep, 'yes');
    assert.deepEqual(groupAfterHeader.chat_metadata.apercus_state, { blocks: { a: 1 } });
    const groupLf = groupAfter.indexOf(0x0a);
    assert.deepEqual(groupAfter.subarray(groupLf + 1), Buffer.from(groupRest, 'utf8'));

    // single 只去掉末尾一个 .png：avatarUrl Weird.png.png -> 目录 Weird.png
    const weirdTarget = { kind: 'single', avatarUrl: 'Weird.png.png', chatId: 'c2' };
    const weirdFile = writeTarget(fx, weirdTarget, makeRawFile({
        chat_metadata: { integrity: 'w-1' },
    }));
    const weirdRes = await postMetadata(fx, core, requestBody({
        target: weirdTarget,
        expectedIntegrity: 'w-1',
        patch: { apercus_memory: { value: 2 } },
    }));
    assertSuccess(weirdRes);
    assert.equal(parseHeaderBytes(fs.readFileSync(weirdFile)).chat_metadata.apercus_memory.value, 2);

    // BOM + CRLF 保留，后续消息字节（含混合换行与二进制外字节）不变。
    const bomTarget = { kind: 'single', avatarUrl: 'Bom.png', chatId: 'c3' };
    const bomRest = Buffer.from('{"mes":"一"}\r\n{"mes":"二"}\n{"mes":"三"}', 'utf8');
    const bomFile = writeTarget(fx, bomTarget, makeRawFile({
        chat_metadata: { integrity: 'b-1' },
    }, { bom: true, newline: '\r\n', rest: bomRest }));
    const bomRes = await postMetadata(fx, core, requestBody({
        target: bomTarget,
        expectedIntegrity: 'b-1',
        patch: { apercus_memory: { bomb: true } },
    }));
    const bomIntegrity = assertSuccess(bomRes);
    const bomAfter = fs.readFileSync(bomFile);
    assert.deepEqual(bomAfter.subarray(0, 3), BOM);
    assert.equal(bomAfter.subarray(3).indexOf(Buffer.from([0xef, 0xbb, 0xbf])), -1);
    const bomCrlf = bomAfter.indexOf(Buffer.from('\r\n', 'utf8'));
    assert.notEqual(bomCrlf, -1);
    assert.equal(bomAfter[bomCrlf - 1], 0x7d); // JSON header 尾 `}`
    assert.deepEqual(bomAfter.subarray(bomCrlf + 2), bomRest);
    const bomHeader = parseHeaderBytes(bomAfter);
    assert.equal(bomHeader.chat_metadata.integrity, bomIntegrity);
    assert.equal(bomHeader.chat_metadata.apercus_memory.bomb, true);

    // 仅 header 无换行：写回仍无换行。
    const noNewlineTarget = { kind: 'single', avatarUrl: 'Flat.png', chatId: 'c4' };
    const noNewlineFile = writeTarget(fx, noNewlineTarget, makeRawFile({
        chat_metadata: { integrity: 'f-1' },
    }, { newline: '' }));
    const noNewlineRes = await postMetadata(fx, core, requestBody({
        target: noNewlineTarget,
        expectedIntegrity: 'f-1',
        patch: { apercus_memory: { flat: true } },
    }));
    const noNewlineIntegrity = assertSuccess(noNewlineRes);
    const noNewlineAfter = fs.readFileSync(noNewlineFile);
    assert.equal(noNewlineAfter.indexOf(0x0a), -1);
    assert.equal(noNewlineAfter.indexOf(0x0d), -1);
    assert.equal(parseHeaderBytes(noNewlineAfter).chat_metadata.integrity, noNewlineIntegrity);
    assertNoTempFiles(fx);
});

test('strict request validation: top-level keys, target canonical identifiers, patch and body limit are 422', async (t) => {
    const fx = makeFixture(t);
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
    const original = makeRawFile({
        chat_metadata: { integrity: 'keep-integrity', keep: 'yes' },
    }, { rest: '{"mes":"untouched"}\n' });
    const file = writeTarget(fx, target, original);
    const { core } = makeClient({ rateLimitPerMinute: 10000 });
    const baseTarget = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };

    const invalidBodies = [
        '{',
        'null',
        '[]',
        '"string"',
        '123',
        {},
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: {}, extra: 1 },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: {} }, path: '/etc/passwd' },
        { target: null, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: {} } },
        { target: [], expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: {} } },
        { target: 'Alice.png', expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: {} } },
        { target: { kind: 'unknown', chatId: 'chat1' }, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: {} } },
        { target: { kind: 'single', avatarUrl: 'Alice.png' }, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: {} } },
        { target: { kind: 'single', chatId: 'chat1' }, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: {} } },
        { target: { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1', path: 'x' }, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: {} } },
        { target: { kind: 'group', chatId: 'chat1', avatarUrl: 'Alice.png' }, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: {} } },
        { target: { kind: 'group' }, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: {} } },
        { target: baseTarget, expectedIntegrity: 7, initialize: false, patch: { apercus_memory: {} } },
        { target: baseTarget, expectedIntegrity: null, initialize: false, patch: { apercus_memory: {} } },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: 1, patch: { apercus_memory: {} } },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: 'false', patch: { apercus_memory: {} } },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: null },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: [] },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: 'x' },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: {} },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: { other: {} } },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: null } },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: [] } },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: 'x' } },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: 3 } },
        { target: baseTarget, expectedIntegrity: 'keep-integrity', initialize: false, patch: { apercus_memory: {}, apercus_state: {}, extra: {} } },
    ];
    for (const body of invalidBodies) {
        const result = await postMetadata(fx, core, body);
        assertFixedError(result, 422, 'invalid_request', MESSAGES.invalid);
    }

    const badIdentifiers = [
        '',
        '.',
        '..',
        'a/b',
        'a\\b',
        'a\x00b',
        'a\x1fb',
        'a\x7fb',
        'a\u0085b',
        'a<b',
        'a>b',
        'a:b',
        'a"b',
        'a|b',
        'a?b',
        'a*b',
        'CON',
        'con',
        'CON.txt',
        'PRN',
        'AUX',
        'NUL',
        'COM1',
        'com9.x',
        'LPT1',
        'LPT9.log',
        'trail.',
        'trail ',
    ];
    for (const bad of badIdentifiers) {
        const groupBody = requestBody({
            target: { kind: 'group', chatId: bad },
            expectedIntegrity: 'keep-integrity',
            patch: { apercus_memory: {} },
        });
        const groupResult = await postMetadata(fx, core, groupBody);
        assertFixedError(groupResult, 422, 'invalid_request', MESSAGES.invalid);
    }

    const badAvatarUrls = [
        'Alice',
        'Alice.PNG',
        'Alice.png ',
        'Alice.png.',
        '.png',
        '..png',
        '../Alice.png',
        'Alice/sub.png',
        'Alice\\sub.png',
        'CON.png',
        'con.txt.png',
        'NUL.png',
        'COM1.png',
        'LPT9.png',
        'Alice .png',
        'Alice..png',
        'Alice\x00.png',
        'Alice\x7f.png',
        'Alice\u0085.png',
        'A<lice.png',
        'A>lice.png',
        'A:lice.png',
        'A"lice.png',
        'A|lice.png',
        'A?lice.png',
        'A*lice.png',
    ];
    for (const avatarUrl of badAvatarUrls) {
        const singleBody = requestBody({
            target: { kind: 'single', avatarUrl, chatId: 'chat1' },
            expectedIntegrity: 'keep-integrity',
            patch: { apercus_memory: {} },
        });
        const singleResult = await postMetadata(fx, core, singleBody);
        assertFixedError(singleResult, 422, 'invalid_request', MESSAGES.invalid);
    }

    // 任意层级 __proto__ 键（含数组内对象）拒绝；constructor / prototype 允许。
    const protoRaw = '{"target":{"kind":"single","avatarUrl":"Alice.png","chatId":"chat1"},"expectedIntegrity":"keep-integrity","initialize":false,"patch":{"apercus_memory":{"ext":{"__proto__":{"polluted":true}}}}}';
    const protoResult = await postMetadata(fx, core, protoRaw);
    assertFixedError(protoResult, 422, 'invalid_request', MESSAGES.invalid);

    const protoInArray = '{"target":{"kind":"group","chatId":"c"},"expectedIntegrity":"e","initialize":false,"patch":{"apercus_memory":{"items":[{"a":{"__proto__":{}}}]}}}';
    const protoArrayResult = await postMetadata(fx, core, protoInArray);
    assertFixedError(protoArrayResult, 422, 'invalid_request', MESSAGES.invalid);

    const protoTop = '{"__proto__":{"polluted":true},"target":{"kind":"group","chatId":"c"},"expectedIntegrity":"e","initialize":false,"patch":{"apercus_memory":{}}}';
    const protoTopResult = await postMetadata(fx, core, protoTop);
    assertFixedError(protoTopResult, 422, 'invalid_request', MESSAGES.invalid);

    assert.equal(containsForbiddenProtoKey(JSON.parse(protoRaw)), true);
    assert.equal(containsForbiddenProtoKey(JSON.parse('{"ext":{"constructor":{},"prototype":{}}}')), false);
    assert.equal(isCanonicalIdentifier('COM10'), true);
    assert.equal(isCanonicalIdentifier('COM1'), false);

    // 4 MiB 上限：Content-Length 与字符串体均先于字段校验拒绝。
    const tooLargeBody = requestBody({
        expectedIntegrity: 'keep-integrity',
        patch: { apercus_memory: { blob: 'x'.repeat(4 * 1024 * 1024) } },
    });
    const tooLarge = await postMetadata(fx, core, tooLargeBody);
    assertFixedError(tooLarge, 422, 'invalid_request', MESSAGES.invalid);

    const tooLargeString = JSON.stringify(tooLargeBody);
    const tooLargeStringRes = await postMetadata(fx, core, tooLargeString);
    assertFixedError(tooLargeStringRes, 422, 'invalid_request', MESSAGES.invalid);

    const declaredTooLarge = await postMetadata(fx, core, requestBody({
        expectedIntegrity: 'keep-integrity',
    }), { headers: { 'content-length': String(4 * 1024 * 1024 + 1) } });
    assertFixedError(declaredTooLarge, 422, 'invalid_request', MESSAGES.invalid);

    // 所有 422 都不得改动原文件。
    assert.deepEqual(fs.readFileSync(file), original);
    assertNoTempFiles(fx);
});

test('missing file 404, missing/illegal directories 403, cross-user isolation 403 and per-user writes', async (t) => {
    const fx = makeFixture(t);
    const { core } = makeClient();
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };

    const missingFile = await postMetadata(fx, core, requestBody({
        expectedIntegrity: 'x',
        initialize: true,
    }));
    assertFixedError(missingFile, 404, 'chat_not_found', MESSAGES.chatNotFound);

    const missingAvatarDir = await postMetadata(fx, core, requestBody({
        target: { kind: 'single', avatarUrl: 'Nobody.png', chatId: 'chat1' },
        expectedIntegrity: 'x',
        initialize: true,
    }));
    assertFixedError(missingAvatarDir, 404, 'chat_not_found', MESSAGES.chatNotFound);

    const missingGroupFile = await postMetadata(fx, core, requestBody({
        target: { kind: 'group', chatId: 'no-such-group' },
        expectedIntegrity: 'x',
        initialize: true,
    }));
    assertFixedError(missingGroupFile, 404, 'chat_not_found', MESSAGES.chatNotFound);

    // 目录配置非法：缺字段 / 非绝对 / 越界。
    const realFile = writeTarget(fx, target, makeRawFile({
        chat_metadata: { integrity: 'root-keep' },
    }));
    const original = fs.readFileSync(realFile);
    const dirVariants = [
        { root: fx.root, groupChats: fx.groupChats },
        { root: fx.root, chats: 7, groupChats: fx.groupChats },
        { root: fx.root, chats: 'chats', groupChats: fx.groupChats },
    ];
    for (const directories of dirVariants) {
        const result = await postMetadata(fx, core, requestBody({
            expectedIntegrity: 'root-keep',
        }), { directories });
        assertFixedError(result, 403, 'forbidden', MESSAGES.forbidden);
    }

    const outsideRoot = path.join(fx.base, 'user-evil');
    const outsideChats = path.join(outsideRoot, 'chats');
    fs.mkdirSync(path.join(outsideChats, 'Alice'), { recursive: true });
    const outsideFile = path.join(outsideChats, 'Alice', 'chat1.jsonl');
    const outsideBytes = makeRawFile({
        chat_metadata: { integrity: 'evil-keep', keep: 'SECRET_PATH_MARKER_5d9e' },
    });
    fs.writeFileSync(outsideFile, outsideBytes);
    const escaped = await postMetadata(fx, core, requestBody({
        expectedIntegrity: 'evil-keep',
        patch: { apercus_memory: { hacked: true } },
    }), {
        directories: { root: fx.root, chats: outsideChats, groupChats: fx.groupChats },
    });
    assertFixedError(escaped, 403, 'forbidden', MESSAGES.forbidden, [
        'SECRET_PATH_MARKER_5d9e',
        outsideChats,
        fx.root,
    ]);
    assert.deepEqual(fs.readFileSync(outsideFile), outsideBytes);
    assert.deepEqual(fs.readFileSync(realFile), original);

    // 跨用户：两个 root 下相同相对路径互不影响；把 alice 的 chats 指向 bob 被拒。
    const base = makeBase(t);
    const alice = createUserDirs(t, base, 'alice');
    const bob = createUserDirs(t, base, 'bob');
    const aliceTarget = target;
    const bobTarget = target;
    const aliceFile = writeTarget(alice, aliceTarget, makeRawFile({
        chat_metadata: { integrity: 'a-1', owner: 'alice' },
    }, { rest: '{"mes":"alice"}\n' }));
    const bobFile = writeTarget(bob, bobTarget, makeRawFile({
        chat_metadata: { integrity: 'b-1', owner: 'bob' },
    }, { rest: '{"mes":"bob"}\n' }));
    const bobBefore = fs.readFileSync(bobFile);

    const aliceRes = await postMetadata(alice, core, requestBody({
        expectedIntegrity: 'a-1',
        patch: { apercus_memory: { owner: 'alice-updated' } },
    }));
    assertSuccess(aliceRes);
    assert.equal(parseHeaderBytes(fs.readFileSync(aliceFile)).chat_metadata.apercus_memory.owner, 'alice-updated');
    assert.deepEqual(fs.readFileSync(bobFile), bobBefore);

    const bobRes = await postMetadata(bob, core, requestBody({
        expectedIntegrity: 'b-1',
        patch: { apercus_memory: { owner: 'bob-updated' } },
    }));
    assertSuccess(bobRes);
    assert.equal(parseHeaderBytes(fs.readFileSync(bobFile)).chat_metadata.apercus_memory.owner, 'bob-updated');

    const bobAfter = fs.readFileSync(bobFile);
    const crossLookup = await postMetadata(alice, core, requestBody({
        expectedIntegrity: 'b-1',
        patch: { apercus_memory: { owner: 'cross-user' } },
    }), {
        directories: { root: alice.root, chats: bob.chats, groupChats: alice.groupChats },
    });
    assertFixedError(crossLookup, 403, 'forbidden', MESSAGES.forbidden);
    assert.deepEqual(fs.readFileSync(bobFile), bobAfter);
    assertNoTempFiles(fx);
});

test('symlink / junction in root, base dir, avatar dir or final file is 403 and target is untouched', async (t) => {
    const fx = makeFixture(t);
    const { core } = makeClient();
    const outsideDir = path.join(fx.base, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideChat = path.join(outsideDir, 'chat1.jsonl');
    const outsideBytes = makeRawFile({
        chat_metadata: { integrity: 'outside-1', keep: 'SECRET_PATH_MARKER_5d9e' },
    }, { rest: '{"mes":"outside"}\n' });
    fs.writeFileSync(outsideChat, outsideBytes);

    // 1) 头像目录是 symlink/junction（chats/Alice -> outside）。
    createDirLink(outsideDir, path.join(fx.chats, 'Alice'));
    const avatarLink = await postMetadata(fx, core, requestBody({
        expectedIntegrity: 'outside-1',
        patch: { apercus_memory: { hacked: true } },
    }));
    assertFixedError(avatarLink, 403, 'forbidden', MESSAGES.forbidden);
    assert.deepEqual(fs.readFileSync(outsideChat), outsideBytes);

    // 2) 最终文件是 symlink/junction（指向目录也算 reparse，先于类型判断拒绝）。
    const finalDir = path.join(fx.chats, 'Final');
    fs.mkdirSync(finalDir, { recursive: true });
    createDirLink(outsideDir, path.join(finalDir, 'chat1.jsonl'));
    const finalLink = await postMetadata(fx, core, requestBody({
        target: { kind: 'single', avatarUrl: 'Final.png', chatId: 'chat1' },
        expectedIntegrity: 'outside-1',
        patch: { apercus_memory: { hacked: true } },
    }));
    assertFixedError(finalLink, 403, 'forbidden', MESSAGES.forbidden);

    // 3) directories.chats 自身是 symlink/junction。
    const realChats = path.join(fx.root, 'chats-real');
    fs.renameSync(fx.chats, realChats);
    createDirLink(realChats, fx.chats);
    const realInside = path.join(realChats, 'Inside');
    fs.mkdirSync(realInside, { recursive: true });
    const insideFile = path.join(realInside, 'chat1.jsonl');
    const insideBytes = makeRawFile({ chat_metadata: { integrity: 'inside-1' } });
    fs.writeFileSync(insideFile, insideBytes);
    const chatsLink = await postMetadata(fx, core, requestBody({
        target: { kind: 'single', avatarUrl: 'Inside.png', chatId: 'chat1' },
        expectedIntegrity: 'inside-1',
        patch: { apercus_memory: { hacked: true } },
    }));
    assertFixedError(chatsLink, 403, 'forbidden', MESSAGES.forbidden);
    assert.deepEqual(fs.readFileSync(insideFile), insideBytes);

    // 4) directories.root 自身是 symlink/junction（独立 fixture，避免被 chats junction 掩盖）。
    const rootFx = makeFixture(t);
    const rootTarget = { kind: 'single', avatarUrl: 'Inside.png', chatId: 'chat1' };
    const rootInsideFile = writeTarget(rootFx, rootTarget, makeRawFile({
        chat_metadata: { integrity: 'inside-root-1' },
    }));
    const rootInsideBytes = fs.readFileSync(rootInsideFile);
    const rootLink = path.join(rootFx.base, 'root-link');
    createDirLink(rootFx.root, rootLink);
    const rootSymlink = await postMetadata(rootFx, core, requestBody({
        target: rootTarget,
        expectedIntegrity: 'inside-root-1',
    }), {
        directories: {
            root: rootLink,
            chats: path.join(rootLink, 'chats'),
            groupChats: path.join(rootLink, 'group chats'),
        },
    });
    assertFixedError(rootSymlink, 403, 'forbidden', MESSAGES.forbidden);
    assert.deepEqual(fs.readFileSync(rootInsideFile), rootInsideBytes);
    assertNoTempFiles(rootFx);

    // 5) groupChats symlink。
    const groupTarget = { kind: 'group', chatId: 'g1' };
    const realGroupAfter = path.join(fx.root, 'group-chats-real');
    fs.renameSync(fx.groupChats, realGroupAfter);
    createDirLink(realGroupAfter, fx.groupChats);
    const groupFile = path.join(realGroupAfter, 'g1.jsonl');
    const groupBytes = makeRawFile({ chat_metadata: { integrity: 'g-real' } });
    fs.writeFileSync(groupFile, groupBytes);
    const groupLink = await postMetadata(fx, core, requestBody({
        target: groupTarget,
        expectedIntegrity: 'g-real',
        patch: { apercus_state: {} },
    }));
    assertFixedError(groupLink, 403, 'forbidden', MESSAGES.forbidden);
    assert.deepEqual(fs.readFileSync(groupFile), groupBytes);
    assert.deepEqual(fs.readFileSync(outsideChat), outsideBytes);
    assertNoTempFiles(fx);
});

test('malformed chat files fail closed with 500 metadata_write_failed and remain unchanged', async (t) => {
    const fx = makeFixture(t);
    const { core, calls } = makeClient();
    const cases = [
        { name: 'empty', bytes: Buffer.alloc(0) },
        { name: 'only-bom', bytes: BOM },
        { name: 'broken-json', bytes: Buffer.from('{"chat_metadata":', 'utf8') },
        { name: 'header-array', bytes: Buffer.from('[]\n', 'utf8') },
        { name: 'header-null', bytes: Buffer.from('null\n', 'utf8') },
        { name: 'header-string', bytes: Buffer.from('"x"\n', 'utf8') },
        { name: 'header-number', bytes: Buffer.from('12\n', 'utf8') },
        { name: 'missing-chat-metadata', bytes: Buffer.from('{"user_name":"u"}\n', 'utf8') },
        { name: 'chat-metadata-null', bytes: Buffer.from('{"chat_metadata":null}\n', 'utf8') },
        { name: 'chat-metadata-array', bytes: Buffer.from('{"chat_metadata":[]}\n', 'utf8') },
        { name: 'chat-metadata-string', bytes: Buffer.from('{"chat_metadata":"x"}\n', 'utf8') },
        { name: 'invalid-utf8-header', bytes: Buffer.from([0x7b, 0xff, 0x7d, 0x0a]) },
        { name: 'integrity-number', bytes: makeRawFile({ chat_metadata: { integrity: 123 } }) },
        { name: 'integrity-bool', bytes: makeRawFile({ chat_metadata: { integrity: true } }) },
        { name: 'integrity-array', bytes: makeRawFile({ chat_metadata: { integrity: [] } }) },
        { name: 'integrity-object', bytes: makeRawFile({ chat_metadata: { integrity: {} } }) },
        { name: 'integrity-zero', bytes: makeRawFile({ chat_metadata: { integrity: 0 } }) },
    ];
    for (let index = 0; index < cases.length; index += 1) {
        const entry = cases[index];
        const target = { kind: 'single', avatarUrl: 'Bad' + index + '.png', chatId: 'chat1' };
        const file = writeTarget(fx, target, entry.bytes);
        const result = await postMetadata(fx, core, requestBody({
            target,
            expectedIntegrity: 'anything',
            initialize: true,
            patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
        }));
        assertFixedError(result, 500, 'metadata_write_failed', MESSAGES.writeFailed, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), entry.bytes, entry.name);
    }
    assert.equal(calls.fetch, 0);
    assertNoTempFiles(fx);
});

test('integrity: strict comparison without trimming; initialize does not bypass non-empty disk slug', async (t) => {
    const fx = makeFixture(t);
    const { core } = makeClient();
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
    const header = {
        chat_metadata: {
            integrity: ' abc ',
            apercus_memory: { old: 1 },
        },
    };
    const file = writeTarget(fx, target, makeRawFile(header, { rest: '{"mes":"m"}\n' }));
    const original = fs.readFileSync(file);

    for (const [expectedIntegrity, initialize] of [
        ['abc', false],
        ['abc', true],
        ['', false],
        ['', true],
        [' abc', false],
        ['abc ', false],
        [' ABC ', false],
        ['SECRET_OLD_SLUG_71aa', true],
        [' abc \n', false],
    ]) {
        const result = await postMetadata(fx, core, requestBody({
            expectedIntegrity,
            initialize,
            patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
        }));
        assertFixedError(result, 409, 'metadata_conflict', MESSAGES.conflict, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), original);
    }

    // initialize:true 但 expected 与磁盘严格相等：正常写入（不引导、不绕过）。
    const matched = await postMetadata(fx, core, requestBody({
        expectedIntegrity: ' abc ',
        initialize: true,
        patch: { apercus_memory: { next: 2 } },
    }));
    const integrity = assertSuccess(matched);
    assert.notEqual(integrity, ' abc ');
    assert.match(integrity, UUID_V4);
    const after = parseHeaderBytes(fs.readFileSync(file));
    assert.equal(after.chat_metadata.integrity, integrity);
    assert.deepEqual(after.chat_metadata.apercus_memory, { next: 2 });
    assertNoTempFiles(fx);
});

test('bootstrap: only empty disk integrity + initialize:true + non-empty expected + absent/empty namespaces succeeds', async (t) => {
    const fx = makeFixture(t);
    const { core } = makeClient();
    const target = { kind: 'single', avatarUrl: 'Boot.png', chatId: 'boot' };

    // 成功引导：missing integrity + both namespaces missing。
    const file = writeTarget(fx, target, makeRawFile({
        user_name: 'boot',
        chat_metadata: { integrity: 'abc' },
    }));
    // 先重置为缺失 integrity 的文件。
    fs.writeFileSync(file, makeRawFile({
        user_name: 'boot',
        chat_metadata: { custom: 'keep' },
    }, { rest: '{"mes":"boot"}\n' }));
    const expectedSeed = 'seed-slug-SECRET_OLD_SLUG_71aa';
    const bootRes = await postMetadata(fx, core, requestBody({
        target,
        expectedIntegrity: expectedSeed,
        initialize: true,
        patch: { apercus_memory: { booted: true } },
    }));
    const bootIntegrity = assertSuccess(bootRes);
    assert.notEqual(bootIntegrity, expectedSeed);
    assert.match(bootIntegrity, UUID_V4);
    const bootHeader = parseHeaderBytes(fs.readFileSync(file));
    assert.equal(bootHeader.user_name, 'boot');
    assert.equal(bootHeader.chat_metadata.custom, 'keep');
    assert.equal(bootHeader.chat_metadata.integrity, bootIntegrity);
    assert.deepEqual(bootHeader.chat_metadata.apercus_memory, { booted: true });

    // 引导后磁盘已有新 slug：携带旧 seed 的并发/后续写 409；携带新 slug 成功。
    const stale = await postMetadata(fx, core, requestBody({
        target,
        expectedIntegrity: expectedSeed,
        initialize: true,
        patch: { apercus_memory: { stale: true } },
    }));
    assertFixedError(stale, 409, 'metadata_conflict', MESSAGES.conflict, SENTINELS);

    const follow = await postMetadata(fx, core, requestBody({
        target,
        expectedIntegrity: bootIntegrity,
        initialize: false,
        patch: { apercus_memory: { follow: true } },
    }));
    assertSuccess(follow);

    // 空态 integrity = null / ""；两个命名空间均缺失或 {} 均允许。
    for (const [label, chatMetadata] of [
        ['null-empty', { integrity: null, apercus_memory: {}, apercus_state: {} }],
        ['empty-string', { integrity: '', apercus_memory: {} }],
        ['missing-null-empty', { integrity: null, apercus_memory: {}, apercus_state: {} }],
    ]) {
        const tgt = { kind: 'single', avatarUrl: 'Boot-' + label + '.png', chatId: 'c' };
        const f = writeTarget(fx, tgt, makeRawFile({
            chat_metadata: { ...chatMetadata, custom: 'keep' },
        }));
        const res = await postMetadata(fx, core, requestBody({
            target: tgt,
            expectedIntegrity: 'seed',
            initialize: true,
            patch: { apercus_memory: { label } },
        }));
        const newIntegrity = assertSuccess(res);
        assert.notEqual(newIntegrity, 'seed');
        const h = parseHeaderBytes(fs.readFileSync(f));
        assert.equal(h.chat_metadata.integrity, newIntegrity);
        assert.equal(h.chat_metadata.custom, 'keep');
        assert.deepEqual(h.chat_metadata.apercus_memory, { label });
    }

    // 不满足引导条件 → 409，原文件保留。
    const badCases = [
        ['initialize-false', { integrity: null }, 'seed', false],
        ['expected-empty', { integrity: null }, '', true],
        ['expected-empty-init-false', { integrity: null }, '', false],
        ['missing-space-nonempty-memory', { integrity: null, apercus_memory: { a: 1 } }, 'seed', true],
        ['missing-nonempty-state', { integrity: '', apercus_state: { a: 1 } }, 'seed', true],
        ['null-namespace', { integrity: null, apercus_memory: null }, 'seed', true],
        ['array-namespace', { integrity: null, apercus_memory: [] }, 'seed', true],
        ['string-namespace', { integrity: null, apercus_state: 'x' }, 'seed', true],
        ['number-namespace', { integrity: null, apercus_memory: 0 }, 'seed', true],
        ['bool-namespace', { integrity: null, apercus_state: false }, 'seed', true],
        ['nonempty-object-state', { integrity: null, apercus_state: { x: 1 } }, 'seed', true],
    ];
    for (let index = 0; index < badCases.length; index += 1) {
        const [label, chatMetadata, expectedIntegrity, initialize] = badCases[index];
        const tgt = { kind: 'single', avatarUrl: 'Bad-' + index + '.png', chatId: label };
        const bytes = makeRawFile({ chat_metadata: chatMetadata });
        const f = writeTarget(fx, tgt, bytes);
        const res = await postMetadata(fx, core, requestBody({
            target: tgt,
            expectedIntegrity,
            initialize,
            patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
        }));
        assertFixedError(res, 409, 'metadata_conflict', MESSAGES.conflict, SENTINELS);
        assert.deepEqual(fs.readFileSync(f), bytes, label);
    }
    assertNoTempFiles(fx);
});

test('rate limit: default 60/min per root, independent buckets, before body validation, resets after window', async (t) => {
    const fx = makeFixture(t);
    let clock = 100000;
    const { core } = makeClient({ now: () => clock });
    const invalidBody = { not: 'a metadata request' };

    for (let i = 0; i < 60; i += 1) {
        const res = await postMetadata(fx, core, invalidBody);
        assertFixedError(res, 422, 'invalid_request', MESSAGES.invalid);
    }
    const limited = await postMetadata(fx, core, invalidBody);
    assertFixedError(limited, 429, 'rate_limited', MESSAGES.rateLimited);

    // 另一 root 的独立桶不受影响。
    const otherUser = createUserDirs(t, fx.base, 'other-user');
    const otherRes = await postMetadata(fx, core, invalidBody, {
        directories: otherUser.directories,
    });
    assertFixedError(otherRes, 422, 'invalid_request', MESSAGES.invalid);

    // root 桶超限后先于 body 校验：请求体即使损坏也返回 429。
    const malformed = await postMetadata(fx, core, '{broken');
    assertFixedError(malformed, 429, 'rate_limited', MESSAGES.rateLimited);

    clock += 60 * 1000;
    const afterWindow = await postMetadata(fx, core, invalidBody);
    assertFixedError(afterWindow, 422, 'invalid_request', MESSAGES.invalid);
});

test('core wraps entire metadata write in root lock: same root serialized, different roots not serialized', async (t) => {
    // 自定义适配器验证锁粒度（无需文件）。
    const base = makeBase(t);
    const fxA = createUserDirs(t, base, 'lock-a');
    const fxB = createUserDirs(t, base, 'lock-b');
    const events = [];
    let releaseA1;
    const gateA1 = new Promise((resolve) => { releaseA1 = resolve; });
    const store = {
        async writeMetadata(directories, request) {
            events.push(['start', directories.root, request.patch.apercus_memory.tag]);
            if (directories.root === fxA.root && request.patch.apercus_memory.tag === 'a1') {
                await gateA1;
            }
            events.push(['end', directories.root, request.patch.apercus_memory.tag]);
            return { ok: true, integrity: '00000000-0000-4000-8000-000000000000' };
        },
    };
    const { core } = makeClient({ chatMetadataStore: store });
    const body = (tag) => requestBody({
        target: { kind: 'group', chatId: 'c' },
        patch: { apercus_memory: { tag } },
    });

    const pA1 = postMetadata(fxA, core, body('a1'));
    await waitFor(() => events.length === 1, 'a1 已进入 store 并持有 root 锁');
    const pA2 = postMetadata(fxA, core, body('a2'));
    const pB = postMetadata(fxB, core, body('b1'));
    await waitFor(() => events.length >= 3, '不同 root 的 b1 已开始并结束');
    assert.deepEqual(events, [
        ['start', fxA.root, 'a1'],
        ['start', fxB.root, 'b1'],
        ['end', fxB.root, 'b1'],
    ]);
    releaseA1();
    const results = await Promise.all([pA1, pA2, pB]);
    assertSuccess(results[0]);
    assertSuccess(results[1]);
    assertSuccess(results[2]);
    const aEvents = events.filter((event) => event[1] === fxA.root);
    assert.deepEqual(aEvents.map((e) => e[0] + ':' + e[2]), ['start:a1', 'end:a1', 'start:a2', 'end:a2']);
});

test('root serialization with real files: concurrent same-integrity writes yield one 200 and one 409, no lost update', async (t) => {
    const fx = makeFixture(t);
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
    const file = writeTarget(fx, target, makeRawFile({
        chat_metadata: { integrity: 'i1', keep: 'yes' },
    }, { rest: '{"mes":"m"}\n' }));
    const { core } = makeClient();
    const bodyA = requestBody({
        expectedIntegrity: 'i1',
        patch: { apercus_memory: { winner: 'A' } },
    });
    const bodyB = requestBody({
        expectedIntegrity: 'i1',
        patch: { apercus_memory: { winner: 'B' } },
    });
    const [resA, resB] = await Promise.all([
        postMetadata(fx, core, bodyA),
        postMetadata(fx, core, bodyB),
    ]);
    const statuses = [resA.statusCode, resB.statusCode].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    const winnerRes = resA.statusCode === 200 ? resA : resB;
    const integrity = assertSuccess(winnerRes);
    const loserRes = resA.statusCode === 409 ? resA : resB;
    assertFixedError(loserRes, 409, 'metadata_conflict', MESSAGES.conflict, SENTINELS);
    const header = parseHeaderBytes(fs.readFileSync(file));
    assert.equal(header.chat_metadata.integrity, integrity);
    assert.equal(['A', 'B'].includes(header.chat_metadata.apercus_memory.winner), true);
    assert.equal(header.chat_metadata.keep, 'yes');
    assertNoTempFiles(fx);
});

test('fingerprint change after baseline read: fd snapshot mismatch and write-time recheck both return 409 without overwrite', async (t) => {
    const fx = makeFixture(t);
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
    const file = writeTarget(fx, target, makeRawFile({
        chat_metadata: { integrity: 'i1', keep: 'yes' },
    }, { rest: '{"mes":"original"}\n' }));
    const original = fs.readFileSync(file);

    // 1) 同一 fd 读取前后 stat 不一致 → 409，不创建临时文件。
    const snapshotWrapper = wrapFs({
        async open(p, flags, mode) {
            const fh = await fs.promises.open(p, flags, mode);
            if ((flags & fs.constants.O_CREAT) === 0) {
                let calls = 0;
                return {
                    async stat(options) {
                        const s = await fh.stat(options);
                        calls += 1;
                        if (calls === 2) {
                            return {
                                dev: s.dev,
                                ino: s.ino,
                                size: s.size + 1n,
                                mtimeNs: s.mtimeNs,
                                mtimeMs: s.mtimeMs,
                                isFile: () => s.isFile(),
                                isSymbolicLink: () => s.isSymbolicLink(),
                                isDirectory: () => s.isDirectory(),
                            };
                        }
                        return s;
                    },
                    read: (...args) => fh.read(...args),
                    write: (...args) => fh.write(...args),
                    chmod: (...args) => fh.chmod(...args),
                    close: () => fh.close(),
                };
            }
            return fh;
        },
    });
    const snapshotCore = makeClient({
        chatMetadataStore: createChatMetadataStore({ fs: snapshotWrapper }),
    }).core;
    const snapshotRes = await postMetadata(fx, snapshotCore, requestBody({
        expectedIntegrity: 'i1',
        patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
    }));
    assertFixedError(snapshotRes, 409, 'metadata_conflict', MESSAGES.conflict, SENTINELS);
    assert.deepEqual(fs.readFileSync(file), original);
    assertNoTempFiles(fx);

    // 2) 临时文件写入阶段目标被外部修改 → 写前复核指纹变化 409，清理临时文件，保留外部修改后的原文件。
    let mutated = false;
    const mutateWrapper = wrapFs({
        async open(p, flags, mode) {
            const fh = await fs.promises.open(p, flags, mode);
            if (!mutated && (flags & fs.constants.O_CREAT) !== 0) {
                mutated = true;
                fs.appendFileSync(file, Buffer.from('{"external":"changed"}\n', 'utf8'));
            }
            return fh;
        },
    });
    const mutateCore = makeClient({
        chatMetadataStore: createChatMetadataStore({ fs: mutateWrapper }),
    }).core;
    const mutateRes = await postMetadata(fx, mutateCore, requestBody({
        expectedIntegrity: 'i1',
        patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
    }));
    assertFixedError(mutateRes, 409, 'metadata_conflict', MESSAGES.conflict, SENTINELS);
    const changed = Buffer.concat([original, Buffer.from('{"external":"changed"}\n', 'utf8')]);
    assert.deepEqual(fs.readFileSync(file), changed);
    assertNoTempFiles(fx);
});

test('readBaseline conflicts: pathStat mismatch, bytes-length mismatch and same size/mtime SHA-256 rewrite', async (t) => {
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
    const makeFx = () => {
        const fx = makeFixture(t);
        const file = writeTarget(fx, target, makeRawFile({
            chat_metadata: { integrity: 'i1', keep: 'yes' },
        }, { rest: '{"mes":"original"}\n' }));
        return { fx, file, original: fs.readFileSync(file) };
    };
    const bodyFor = () => requestBody({
        expectedIntegrity: 'i1',
        patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
    });

    // 1) 打开 fd 的 stat 与路径 lstat 不一致（pathStat 冲突）→ 409。
    {
        const { fx, file, original } = makeFx();
        const realFile = await fs.promises.realpath(file);
        const wrapper = wrapFs({
            async lstat(p, options) {
                const stat = await fs.promises.lstat(p, options);
                if (path.resolve(p).toLowerCase() === path.resolve(realFile).toLowerCase()) {
                    return {
                        dev: stat.dev,
                        ino: stat.ino + 1n,
                        size: stat.size,
                        mtimeNs: stat.mtimeNs,
                        mtimeMs: stat.mtimeMs,
                        mode: stat.mode,
                        isFile: () => stat.isFile(),
                        isDirectory: () => stat.isDirectory(),
                        isSymbolicLink: () => stat.isSymbolicLink(),
                    };
                }
                return stat;
            },
        });
        const core = makeClient({
            chatMetadataStore: createChatMetadataStore({ fs: wrapper }),
        }).core;
        const res = await postMetadata(fx, core, bodyFor());
        assertFixedError(res, 409, 'metadata_conflict', MESSAGES.conflict, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), original);
        assertNoTempFiles(fx);
    }

    // 2) 同一 fd 前后 stat 一致但实际读到的字节数少于 size（bytes-length 冲突）→ 409。
    {
        const { fx, file, original } = makeFx();
        const wrapper = wrapFs({
            async open(p, flags, mode) {
                const fh = await fs.promises.open(p, flags, mode);
                if ((flags & fs.constants.O_CREAT) === 0) {
                    let trimmed = false;
                    return {
                        stat: (...args) => fh.stat(...args),
                        async read(buffer, offset, length, position) {
                            const result = await fh.read(buffer, offset, length, position);
                            if (!trimmed && result.bytesRead > 0) {
                                trimmed = true;
                                return { ...result, bytesRead: result.bytesRead - 1 };
                            }
                            return result;
                        },
                        write: (...args) => fh.write(...args),
                        chmod: (...args) => fh.chmod(...args),
                        close: (...args) => fh.close(...args),
                    };
                }
                return fh;
            },
        });
        const core = makeClient({
            chatMetadataStore: createChatMetadataStore({ fs: wrapper }),
        }).core;
        const res = await postMetadata(fx, core, bodyFor());
        assertFixedError(res, 409, 'metadata_conflict', MESSAGES.conflict, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), original);
        assertNoTempFiles(fx);
    }

    // 3) 同 size、同 ino、同 mtime 的内容改写：仅 SHA-256 指纹变化也必须 409。
    {
        const { fx, file, original } = makeFx();
        const fixedDate = new Date('2026-01-01T00:00:00.000Z');
        fs.utimesSync(file, fixedDate, fixedDate);
        const beforeStat = fs.statSync(file, { bigint: true });
        const originalText = original.toString('utf8');
        const tamperedText = originalText.replace('original', 'tampered');
        assert.notEqual(tamperedText, originalText);
        const tampered = Buffer.from(tamperedText, 'utf8');
        assert.equal(tampered.length, original.length);
        assert.notDeepEqual(tampered, original);

        let mutated = false;
        const wrapper = wrapFs({
            async open(p, flags, mode) {
                if (!mutated && (flags & fs.constants.O_CREAT) !== 0) {
                    mutated = true;
                    const fd = fs.openSync(file, 'r+');
                    fs.writeSync(fd, tampered, 0, tampered.length, 0);
                    fs.closeSync(fd);
                    fs.utimesSync(file, fixedDate, fixedDate);
                }
                return fs.promises.open(p, flags, mode);
            },
        });
        const core = makeClient({
            chatMetadataStore: createChatMetadataStore({ fs: wrapper }),
        }).core;
        const res = await postMetadata(fx, core, bodyFor());
        assertFixedError(res, 409, 'metadata_conflict', MESSAGES.conflict, SENTINELS);
        const afterStat = fs.statSync(file, { bigint: true });
        assert.equal(afterStat.dev, beforeStat.dev);
        assert.equal(afterStat.ino, beforeStat.ino);
        assert.equal(afterStat.size, beforeStat.size);
        assert.equal(afterStat.mtimeNs, beforeStat.mtimeNs);
        assert.deepEqual(fs.readFileSync(file), tampered);
        assertNoTempFiles(fx);
    }
});

test('temp file handling: EEXIST retry/exhaustion, chmod/close/unlink failures and mode preservation', async (t) => {
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
    const makeFx = () => {
        const fx = makeFixture(t);
        const file = writeTarget(fx, target, makeRawFile({
            chat_metadata: { integrity: 'i1', keep: 'yes' },
        }, { rest: '{"mes":"original"}\n' }));
        return { fx, file, original: fs.readFileSync(file) };
    };
    const bodyFor = () => requestBody({
        expectedIntegrity: 'i1',
        patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
    });

    // 1) 临时文件 O_EXCL 偶发 EEXIST 重试后成功。
    {
        const { fx, file } = makeFx();
        let attempts = 0;
        const wrapper = wrapFs({
            async open(p, flags, mode) {
                if ((flags & fs.constants.O_CREAT) !== 0) {
                    attempts += 1;
                    if (attempts <= 3) {
                        const error = new Error('temp exists');
                        error.code = 'EEXIST';
                        throw error;
                    }
                }
                return fs.promises.open(p, flags, mode);
            },
        });
        const core = makeClient({
            chatMetadataStore: createChatMetadataStore({ fs: wrapper }),
        }).core;
        const res = await postMetadata(fx, core, bodyFor());
        const integrity = assertSuccess(res);
        assert.equal(attempts, 4);
        assert.equal(parseHeaderBytes(fs.readFileSync(file)).chat_metadata.integrity, integrity);
        assertNoTempFiles(fx);
    }

    // 2) 临时文件持续 EEXIST 耗尽重试 → 500，原文件不变。
    {
        const { fx, file, original } = makeFx();
        let attempts = 0;
        const wrapper = wrapFs({
            async open(p, flags, mode) {
                if ((flags & fs.constants.O_CREAT) !== 0) {
                    attempts += 1;
                    const error = new Error('temp exists');
                    error.code = 'EEXIST';
                    throw error;
                }
                return fs.promises.open(p, flags, mode);
            },
        });
        const core = makeClient({
            chatMetadataStore: createChatMetadataStore({ fs: wrapper }),
        }).core;
        const res = await postMetadata(fx, core, bodyFor());
        assertFixedError(res, 500, 'metadata_write_failed', MESSAGES.writeFailed, SENTINELS);
        assert.equal(attempts, 16);
        assert.deepEqual(fs.readFileSync(file), original);
        assertNoTempFiles(fx);
    }

    // 3) 临时文件 chmod 失败 → 500，清理临时并保留原文件。
    {
        const { fx, file, original } = makeFx();
        const wrapper = wrapFs({
            async open(p, flags, mode) {
                const fh = await fs.promises.open(p, flags, mode);
                if ((flags & fs.constants.O_CREAT) !== 0) {
                    return {
                        stat: (...args) => fh.stat(...args),
                        read: (...args) => fh.read(...args),
                        write: (...args) => fh.write(...args),
                        chmod: async () => {
                            const error = new Error('chmod denied');
                            error.code = 'EPERM';
                            throw error;
                        },
                        close: (...args) => fh.close(...args),
                    };
                }
                return fh;
            },
        });
        const core = makeClient({
            chatMetadataStore: createChatMetadataStore({ fs: wrapper }),
        }).core;
        const res = await postMetadata(fx, core, bodyFor());
        assertFixedError(res, 500, 'metadata_write_failed', MESSAGES.writeFailed, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), original);
        assertNoTempFiles(fx);
    }

    // 4) 临时文件 close 失败 → 500，清理临时并保留原文件。
    {
        const { fx, file, original } = makeFx();
        const wrapper = wrapFs({
            async open(p, flags, mode) {
                const fh = await fs.promises.open(p, flags, mode);
                if ((flags & fs.constants.O_CREAT) !== 0) {
                    let closed = false;
                    return {
                        stat: (...args) => fh.stat(...args),
                        read: (...args) => fh.read(...args),
                        write: (...args) => fh.write(...args),
                        chmod: (...args) => fh.chmod(...args),
                        async close() {
                            if (!closed) {
                                closed = true;
                                await fh.close();
                            }
                            const error = new Error('close failed');
                            error.code = 'EIO';
                            throw error;
                        },
                    };
                }
                return fh;
            },
        });
        const core = makeClient({
            chatMetadataStore: createChatMetadataStore({ fs: wrapper }),
        }).core;
        const res = await postMetadata(fx, core, bodyFor());
        assertFixedError(res, 500, 'metadata_write_failed', MESSAGES.writeFailed, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), original);
        assertNoTempFiles(fx);
    }

    // 5) 清理临时文件 unlink 失败 → 500；原文件保留（临时文件因模拟 unlink 失败仍在）。
    {
        const { fx, file, original } = makeFx();
        let unlinkCalls = 0;
        const wrapper = wrapFs({
            async rename() {
                const error = new Error('rename denied');
                error.code = 'EPERM';
                throw error;
            },
            async unlink() {
                unlinkCalls += 1;
                const error = new Error('unlink denied');
                error.code = 'EPERM';
                throw error;
            },
        });
        const core = makeClient({
            chatMetadataStore: createChatMetadataStore({ fs: wrapper }),
        }).core;
        const res = await postMetadata(fx, core, bodyFor());
        assertFixedError(res, 500, 'metadata_write_failed', MESSAGES.writeFailed, SENTINELS);
        assert.equal(unlinkCalls, 1);
        assert.deepEqual(fs.readFileSync(file), original);
        assert.equal(listTempFiles(fx.base).length, 1);
    }

    // 6) 原文件权限位保留。
    {
        const { fx, file } = makeFx();
        fs.chmodSync(file, 0o600);
        const beforeMode = fs.statSync(file).mode & 0o7777;
        const core = makeClient().core;
        const res = await postMetadata(fx, core, bodyFor());
        const integrity = assertSuccess(res);
        const afterMode = fs.statSync(file).mode & 0o7777;
        assert.equal(afterMode, beforeMode);
        if (process.platform !== 'win32') assert.equal(afterMode, 0o600);
        assert.equal(parseHeaderBytes(fs.readFileSync(file)).chat_metadata.integrity, integrity);
        assertNoTempFiles(fx);
    }
});

test('write failures: temp create/write/rename errors return 500 metadata_write_failed, keep original and clean temp', async (t) => {
    const target = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
    const makeWritableFixture = (t) => {
        const fx = makeFixture(t);
        const file = writeTarget(fx, target, makeRawFile({
            chat_metadata: { integrity: 'i1', keep: 'yes' },
        }, { rest: '{"mes":"original"}\n' }));
        const original = fs.readFileSync(file);
        return { fx, file, original };
    };

    // 1) 临时文件排他创建失败。
    {
        const { fx, file, original } = makeWritableFixture(t);
        const wrapper = wrapFs({
            async open(p, flags, mode) {
                if ((flags & fs.constants.O_CREAT) !== 0) {
                    const error = new Error('create denied');
                    error.code = 'EACCES';
                    throw error;
                }
                return fs.promises.open(p, flags, mode);
            },
        });
        const core = makeClient({
            chatMetadataStore: createChatMetadataStore({ fs: wrapper }),
        }).core;
        const res = await postMetadata(fx, core, requestBody({
            expectedIntegrity: 'i1',
            patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
        }));
        assertFixedError(res, 500, 'metadata_write_failed', MESSAGES.writeFailed, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), original);
        assertNoTempFiles(fx);
    }

    // 2) 临时文件写入失败。
    {
        const { fx, file, original } = makeWritableFixture(t);
        const wrapper = wrapFs({
            async open(p, flags, mode) {
                const fh = await fs.promises.open(p, flags, mode);
                if ((flags & fs.constants.O_CREAT) !== 0) {
                    return {
                        stat: (...args) => fh.stat(...args),
                        read: (...args) => fh.read(...args),
                        write: async () => {
                            const error = new Error('disk full');
                            error.code = 'ENOSPC';
                            throw error;
                        },
                        chmod: (...args) => fh.chmod(...args),
                        close: (...args) => fh.close(...args),
                    };
                }
                return fh;
            },
        });
        const core = makeClient({
            chatMetadataStore: createChatMetadataStore({ fs: wrapper }),
        }).core;
        const res = await postMetadata(fx, core, requestBody({
            expectedIntegrity: 'i1',
            patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
        }));
        assertFixedError(res, 500, 'metadata_write_failed', MESSAGES.writeFailed, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), original);
        assertNoTempFiles(fx);
    }

    // 3) rename 失败。
    {
        const { fx, file, original } = makeWritableFixture(t);
        const wrapper = wrapFs({
            async rename() {
                const error = new Error('rename denied');
                error.code = 'EPERM';
                throw error;
            },
        });
        const core = makeClient({
            chatMetadataStore: createChatMetadataStore({ fs: wrapper }),
        }).core;
        const res = await postMetadata(fx, core, requestBody({
            expectedIntegrity: 'i1',
            patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
        }));
        assertFixedError(res, 500, 'metadata_write_failed', MESSAGES.writeFailed, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), original);
        assertNoTempFiles(fx);
    }

    // 4) 适配器抛未知错误 / 返回畸形结果：固定 500 文案，不回显错误细节。
    {
        const fx = makeFixture(t);
        const target2 = { kind: 'single', avatarUrl: 'Alice.png', chatId: 'chat1' };
        const file = writeTarget(fx, target2, makeRawFile({
            chat_metadata: { integrity: 'i1' },
        }));
        const original = fs.readFileSync(file);
        const coreThrow = makeClient({
            chatMetadataStore: {
                async writeMetadata() {
                    const error = new Error('SECRET_PATH_MARKER_5d9e SECRET_PATCH_MARKER_8f2c');
                    throw error;
                },
            },
        }).core;
        const resThrow = await postMetadata(fx, coreThrow, requestBody({
            expectedIntegrity: 'i1',
            patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
        }));
        assertFixedError(resThrow, 500, 'metadata_write_failed', MESSAGES.writeFailed, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), original);

        const coreMalformed = makeClient({
            chatMetadataStore: {
                async writeMetadata() { return { ok: false, integrity: 'SECRET_OLD_SLUG_71aa' }; },
            },
        }).core;
        const resMalformed = await postMetadata(fx, coreMalformed, requestBody({
            expectedIntegrity: 'i1',
            patch: { apercus_memory: { marker: 'SECRET_PATCH_MARKER_8f2c' } },
        }));
        assertFixedError(resMalformed, 500, 'metadata_write_failed', MESSAGES.writeFailed, SENTINELS);
        assert.deepEqual(fs.readFileSync(file), original);
    }
});
