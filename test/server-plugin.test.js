'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

test('plugin exports the loader-required info and init', () => {
    const plugin = require('../server/index.js');
    assert.equal(typeof plugin.info, 'object');
    assert.equal(plugin.info.id, 'apercus-gateway');
    assert.match(plugin.info.id, /^[a-z0-9_-]+$/);
    assert.equal(typeof plugin.info.name, 'string');
    assert.equal(typeof plugin.info.description, 'string');
    assert.equal(typeof plugin.init, 'function');
});

test('binding namespace constant targets the v3 name', () => {
    const { BINDING_SECRET_KEY } = require('../server/core.js');
    assert.equal(BINDING_SECRET_KEY, 'apercus_gateway');
});

test('init fails closed when the loader cwd is not a SillyTavern root', async () => {
    const previous = process.cwd();
    const projectRoot = path.resolve(__dirname, '..');
    const calls = [];
    const router = {
        get(y, handler) { calls.push(['get', y, handler]); },
        post(y, handler) { calls.push(['post', y, handler]); },
    };
    try {
        process.chdir(projectRoot);
        await assert.rejects(
            require('../server/index.js').init(router),
            /SillyTavern/,
        );
        assert.equal(calls.length, 0);
    } finally {
        process.chdir(previous);
    }
});

test('init validation failure does not start the relay or background reconcile', async () => {
    const previous = process.cwd();
    const previousHosts = process.env.APERCUS_ALLOWED_HOSTS;
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agw-plugin-badhost-'));
    const calls = [];
    const router = {
        get(y, handler) { calls.push(['get', y, handler]); },
        post(y, handler) { calls.push(['post', y, handler]); },
    };
    globalThis.__AG_TEST_STARTUP_CALLED__ = false;
    try {
        await fs.mkdir(path.join(tempRoot, 'src', 'endpoints'), { recursive: true });
        await fs.writeFile(path.join(tempRoot, 'package.json'), '{"name":"fake-st","type":"module"}\n');
        await fs.writeFile(path.join(tempRoot, 'src', 'endpoints', 'secrets.js'), [
            'export function readSecret() { return null; }',
            'export const SECRET_KEYS = { CUSTOM: "api_key_custom" };',
            'export class SecretManager {',
            '  constructor() {}',
            '  async readSecret() { return null; }',
            '  async writeSecret() { return "id"; }',
            '  async deleteSecret() {}',
            '  getAllSecrets() { return []; }',
            '}',
            '',
        ].join('\n'));
        await fs.writeFile(path.join(tempRoot, 'src', 'users.js'), [
            'export function getUserDirectoriesList() {',
            '  globalThis.__AG_TEST_STARTUP_CALLED__ = true;',
            '  return [];',
            '}',
            '',
        ].join('\n'));
        process.chdir(tempRoot);
        process.env.APERCUS_ALLOWED_HOSTS = 'bad host';
        await assert.rejects(
            require('../server/index.js').init(router),
            /allowedHosts|host/i,
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(calls.length, 0);
        assert.equal(globalThis.__AG_TEST_STARTUP_CALLED__, false);
    } finally {
        if (previousHosts === undefined) delete process.env.APERCUS_ALLOWED_HOSTS;
        else process.env.APERCUS_ALLOWED_HOSTS = previousHosts;
        delete globalThis.__AG_TEST_STARTUP_CALLED__;
        process.chdir(previous);
        await fs.rm(tempRoot, { recursive: true, force: true });
    }
});

test('init mounts routes without waiting for slow startup reconcile and handlers wait for it', async () => {
    const previous = process.cwd();
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agw-plugin-init-'));
    const calls = [];
    const router = {
        get(y, handler) { calls.push(['get', y, handler]); },
        post(y, handler) { calls.push(['post', y, handler]); },
    };
    let resolveGate;
    const gate = new Promise((resolve) => { resolveGate = resolve; });
    globalThis.__AG_TEST_STARTUP_GATE__ = gate;
    try {
        await fs.mkdir(path.join(tempRoot, 'src', 'endpoints'), { recursive: true });
        await fs.writeFile(path.join(tempRoot, 'package.json'), '{"name":"fake-st","type":"module"}\n');
        await fs.writeFile(path.join(tempRoot, 'src', 'endpoints', 'secrets.js'), [
            'export function readSecret() { return null; }',
            'export const SECRET_KEYS = { CUSTOM: "api_key_custom" };',
            'export class SecretManager {',
            '  constructor() {}',
            '  async readSecret() { return null; }',
            '  async writeSecret() { return "id"; }',
            '  async deleteSecret() {}',
            '  getAllSecrets() { return []; }',
            '}',
            '',
        ].join('\n'));
        await fs.writeFile(path.join(tempRoot, 'src', 'users.js'), [
            'export function getUserDirectoriesList() {',
            '  return globalThis.__AG_TEST_STARTUP_GATE__;',
            '}',
            '',
        ].join('\n'));
        process.chdir(tempRoot);
        const plugin = require('../server/index.js');
        const started = Date.now();
        await plugin.init(router);
        assert.ok(Date.now() - started < 1000, 'init must not await slow startup reconcile');
        assert.equal(calls.length, 17);
        assert.equal(calls.some((item) => item[1] === '/status'), true);
        for (const routePath of ['/relay-sync', '/memory/count', '/memory/chat', '/memory/metadata']) {
            assert.equal(calls.some((item) => item[1] === routePath), true, routePath);
        }

        const statusHandler = calls.find((item) => item[1] === '/status')[2];
        let settled = false;
        let statusCode = null;
        const res = {
            setHeader() {},
            end() { statusCode = this.statusCode; },
        };
        const pending = statusHandler({
            method: 'GET',
            url: '/api/plugins/apercus-gateway/status',
            headers: { host: 'localhost:8000' },
            user: { directories: { root: path.join(tempRoot, 'data', 'alice') } },
        }, res).then(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(settled, false, 'handler must wait for startup reconcile');

        resolveGate([]);
        await pending;
        assert.equal(settled, true);
        assert.equal(statusCode, 200);
        await plugin.exit();
    } finally {
        delete globalThis.__AG_TEST_STARTUP_GATE__;
        process.chdir(previous);
        await fs.rm(tempRoot, { recursive: true, force: true });
    }
});
