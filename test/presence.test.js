'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let P;

before(async () => {
    P = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'presence.mjs')).href);
});

const alice = { id: 'alice00001', name: 'Alice', aliases: ['小爱', 'A'], alwaysInject: false };
const bob = { id: 'bob000001', name: 'Bob', aliases: ['老鲍'], alwaysInject: false };
const carol = { id: 'carol00001', name: 'Carol', aliases: [], alwaysInject: true };
const characters = [alice, bob, carol];

test('findPresentCharacters matches CJK name and alias substrings', () => {
    const result = P.findPresentCharacters({
        messages: [{ text: '今天小爱和老鲍一起出门。' }],
        characters,
    });
    assert.deepEqual(result, { ok: true, present: ['alice00001', 'bob000001'] });
});

test('findPresentCharacters matches Latin words case-insensitively with boundaries', () => {
    const result = P.findPresentCharacters({
        messages: [{ text: 'alice said hello, then BOB left.' }],
        characters,
    });
    assert.deepEqual(result, { ok: true, present: ['alice00001', 'bob000001'] });

    const notMatched = P.findPresentCharacters({
        messages: [{ text: 'AIs and CATs and alice2 are not matches. Categories too.' }],
        characters,
    });
    assert.deepEqual(notMatched, { ok: true, present: [] });

    const single = P.findPresentCharacters({
        messages: [{ text: 'A big day' }],
        characters,
    });
    assert.deepEqual(single, { ok: true, present: ['alice00001'] });
});

test('findPresentCharacters normalizes width, zero-width characters and case', () => {
    const zhou = { id: 'zhou00001', name: '周伯', aliases: [], alwaysInject: false };
    const result = P.findPresentCharacters({
        messages: [{ text: 'ＡＬＩＣＥ and 周\u200B伯' }],
        characters: [alice, zhou],
    });
    assert.deepEqual(result, { ok: true, present: ['alice00001', 'zhou00001'] });
});

test('findPresentCharacters counts the speaker line as part of a floor', () => {
    const result = P.findPresentCharacters({
        messages: [{ text: '……', name: 'Bob' }],
        characters,
    });
    assert.deepEqual(result, { ok: true, present: ['bob000001'] });
});

test('findPresentCharacters ignores avatar metadata and has no current-character shortcut', () => {
    const result = P.findPresentCharacters({
        messages: [{ text: '...', npc: 'alice00001', original_avatar: 'alice.png' }],
        characters,
        currentAvatar: 'alice00001',
    });
    assert.deepEqual(result, { ok: true, present: [] });
});

test('findPresentCharacters returns each character once and preserves roster order', () => {
    const result = P.findPresentCharacters({
        messages: [
            { text: 'Bob sees Alice' },
            { text: 'Alice again, 老鲍 too' },
        ],
        characters,
    });
    assert.deepEqual(result, { ok: true, present: ['alice00001', 'bob000001'] });
});

test('findPresentCharacters fails closed on invalid input', () => {
    assert.equal(P.findPresentCharacters(null).ok, false);
    assert.equal(P.findPresentCharacters({ messages: null, characters }).ok, false);
    assert.equal(P.findPresentCharacters({ messages: [{ text: 1 }], characters }).ok, false);
    assert.equal(P.findPresentCharacters({ messages: [{ text: 'x', name: 1 }], characters }).ok, false);
    assert.equal(P.findPresentCharacters({
        messages: [],
        characters: [{ id: '', name: 'A', aliases: [], alwaysInject: false }],
    }).ok, false);
    assert.equal(P.findPresentCharacters({
        messages: [],
        characters: [{ id: 'alice00001', name: 'A', aliases: [1], alwaysInject: false }],
    }).ok, false);
    assert.equal(P.findPresentCharacters({
        messages: [],
        characters: [{ id: 'alice00001', name: 'A', avatar: 'a.png', alwaysInject: false }],
    }).ok, false);
    assert.equal(P.findPresentCharacters({
        messages: [],
        characters: [
            { id: 'alice00001', name: 'A', aliases: [], alwaysInject: false },
            { id: 'bob000001', name: 'a', aliases: [], alwaysInject: false },
        ],
    }).ok, false);
});

test('selectStateTargets mounts present characters plus always-inject ones', () => {
    const some = P.selectStateTargets({ messages: [{ text: '老鲍你好' }], characters });
    assert.deepEqual(some, { ok: true, present: ['bob000001'], targets: ['bob000001', 'carol00001'] });

    const none = P.selectStateTargets({ messages: [{ text: '天气不错' }], characters });
    assert.deepEqual(none, { ok: true, present: [], targets: ['carol00001'] });

    assert.equal(P.selectStateTargets({ messages: [], characters: 'no' }).ok, false);
});
