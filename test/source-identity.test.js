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

test('buildSourceIdentity hashes stripped text and sets role/npc rules', async () => {
    const plain = H.hashText('正文');
    const single = await S.buildSourceIdentity({
        messageid: 2,
        text: '正文<!--apercus-recall-->',
        isUser: true,
        isGroup: false,
        npc: 'ignored.png',
    });
    assert.deepEqual(single, {
        ok: true,
        source: { messageid: 2, hash: plain, role: 'user', npc: null },
    });

    const group = await S.buildSourceIdentity({
        messageid: 3,
        text: '正文',
        isUser: false,
        isGroup: true,
        npc: 'alice.png',
    });
    assert.equal(group.ok, true);
    assert.deepEqual(group.source, {
        messageid: 3,
        hash: plain,
        role: 'assistant',
        npc: 'alice.png',
    });
});

test('buildSourceIdentity validates input and missing group npc stays null', async () => {
    const group = await S.buildSourceIdentity({
        messageid: 0,
        text: '',
        isUser: false,
        isGroup: true,
    });
    assert.equal(group.ok, true);
    assert.equal(group.source.npc, null);
    assert.equal((await S.buildSourceIdentity(null)).ok, false);
    assert.equal((await S.buildSourceIdentity({
        messageid: -1,
        text: 'x',
        isUser: true,
        isGroup: false,
    })).ok, false);
    assert.equal((await S.buildSourceIdentity({
        messageid: 0,
        text: 'x',
        isUser: true,
        isGroup: true,
        npc: 1,
    })).ok, false);
});
