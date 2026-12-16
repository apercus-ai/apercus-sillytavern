'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let Files;

before(async () => {
    Files = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'st-files-adapter.mjs')).href);
});

function fakeFetch(handler) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url, init });
        return handler(url, init);
    };
    return { fetchImpl, calls };
}

const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': 'secret-token' };

test('upload posts the base64 UTF-8 text and returns the ST path', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
        ok: true,
        status: 200,
        json: async () => ({ path: '/user/files/apercus-audit-abc.json' }),
    }));
    const api = Files.createStFilesAdapter({ fetchImpl, getRequestHeaders: () => headers });

    const result = await api.upload({ fileName: 'apercus-audit-abc.json', text: '审计✓' });
    assert.deepEqual(result, { ok: true, path: '/user/files/apercus-audit-abc.json' });
    assert.equal(calls[0].url, '/api/files/upload');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(calls[0].init.headers, headers);
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.name, 'apercus-audit-abc.json');
    assert.equal(Buffer.from(body.data, 'base64').toString('utf8'), '审计✓');
});

test('read fetches the encoded user file path and maps 404 to not_found', async () => {
    const { fetchImpl, calls } = fakeFetch((url) => (
        url === '/user/files/apercus-audit-abc.json'
            ? { ok: true, status: 200, text: async () => '{"schema":1,"entries":[]}' }
            : { ok: false, status: 404 }
    ));
    const api = Files.createStFilesAdapter({ fetchImpl, getRequestHeaders: () => headers });
    assert.deepEqual(await api.read({ fileName: 'apercus-audit-abc.json' }), {
        ok: true,
        text: '{"schema":1,"entries":[]}',
    });
    assert.equal(calls[0].url, '/user/files/apercus-audit-abc.json');
    assert.equal(calls[0].init.method, 'GET');
    assert.deepEqual(await api.read({ fileName: 'missing.json' }), { ok: false, reason: 'not_found' });
});

test('remove posts the files path and maps 404 to not_found', async () => {
    const { fetchImpl, calls } = fakeFetch((url, init) => {
        const body = JSON.parse(init.body);
        return body.path === 'user/files/present.json'
            ? { ok: true, status: 200 }
            : { ok: false, status: 404 };
    });
    const api = Files.createStFilesAdapter({ fetchImpl, getRequestHeaders: () => headers });
    assert.deepEqual(await api.remove({ fileName: 'present.json' }), { ok: true });
    assert.equal(calls[0].url, '/api/files/delete');
    assert.deepEqual(JSON.parse(calls[0].init.body), { path: 'user/files/present.json' });
    assert.deepEqual(await api.remove({ fileName: 'missing.json' }), { ok: false, reason: 'not_found' });
});

test('rejects unsafe file names before any request', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ ok: true, status: 200 }));
    const api = Files.createStFilesAdapter({ fetchImpl });
    for (const fileName of ['../x.json', '.hidden', 'a/b.json', '', 'a b.json']) {
        assert.deepEqual(await api.upload({ fileName, text: 'x' }), { ok: false, reason: 'invalid_filename' });
        assert.deepEqual(await api.read({ fileName }), { ok: false, reason: 'invalid_filename' });
        assert.deepEqual(await api.remove({ fileName }), { ok: false, reason: 'invalid_filename' });
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(await api.upload({ fileName: 'ok.json', text: 1 }), { ok: false, reason: 'invalid_text' });
});

test('headers default to JSON content type and survive a throwing provider', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ ok: true, status: 200, json: async () => ({ path: '/user/files/a.json' }) }));
    const noProvider = Files.createStFilesAdapter({ fetchImpl });
    assert.equal((await noProvider.upload({ fileName: 'a.json', text: 'x' })).ok, true);
    assert.deepEqual(calls[0].init.headers, { 'Content-Type': 'application/json' });

    const throwing = Files.createStFilesAdapter({
        fetchImpl,
        getRequestHeaders: () => { throw new Error('no context'); },
    });
    assert.equal((await throwing.upload({ fileName: 'a.json', text: 'x' })).ok, true);
    assert.deepEqual(calls[1].init.headers, { 'Content-Type': 'application/json' });
});

test('network and HTTP failures carry no upstream body or headers', async () => {
    const throwing = Files.createStFilesAdapter({
        fetchImpl: async () => { throw new Error('boom'); },
    });
    assert.deepEqual(await throwing.read({ fileName: 'a.json' }), { ok: false, reason: 'network_error' });
    assert.deepEqual(await throwing.upload({ fileName: 'a.json', text: 'x' }), { ok: false, reason: 'network_error' });
    assert.deepEqual(await throwing.remove({ fileName: 'a.json' }), { ok: false, reason: 'network_error' });

    const failing = Files.createStFilesAdapter({
        fetchImpl: async () => ({
            ok: false,
            status: 500,
            text: async () => 'raw upstream error with Authorization: Bearer secret',
        }),
    });
    const result = await failing.read({ fileName: 'a.json' });
    assert.deepEqual(result, { ok: false, reason: 'http_500' });
    assert.equal(JSON.stringify(result).includes('secret'), false);
});
