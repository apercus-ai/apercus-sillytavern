'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let S;
let H;

before(async () => {
    S = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'source-identity.mjs')).href);
    H = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'tag-codec.mjs')).href);
});

test('buildSourceIdentity hashes stripped text and only records the ST send role', async () => {
    const plain = H.hashText('正文');
    const user = await S.buildSourceIdentity({
        messageid: 2,
        text: '正文<!--apercus-recall-->',
        isUser: true,
    });
    assert.deepEqual(user, {
        ok: true,
        source: { messageid: 2, hash: plain, role: 'user' },
    });

    const assistant = await S.buildSourceIdentity({
        messageid: 3,
        text: '正文',
        isUser: false,
    });
    assert.deepEqual(assistant.source, {
        messageid: 3,
        hash: plain,
        role: 'assistant',
    });
});

test('buildSourceIdentity validates input without guessing a group speaker', async () => {
    assert.equal((await S.buildSourceIdentity(null)).ok, false);
    assert.equal((await S.buildSourceIdentity({
        messageid: -1,
        text: 'x',
        isUser: true,
    })).ok, false);
    assert.equal((await S.buildSourceIdentity({
        messageid: 0,
        text: 'x',
        isUser: 'yes',
    })).ok, false);
    const withIgnoredAvatar = await S.buildSourceIdentity({
        messageid: 0,
        text: 'x',
        isUser: false,
        npc: 'alice.png',
        isGroup: true,
    });
    assert.equal(withIgnoredAvatar.ok, true);
    assert.equal(Object.hasOwn(withIgnoredAvatar.source, 'npc'), false);
});
