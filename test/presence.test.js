'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let P;

before(async () => {
    P = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'presence.mjs')).href);
});

const characters = [
    { avatar: 'alice.png', name: 'Alice', aliases: ['小爱', 'A'] },
    { avatar: 'bob.png', name: 'Bob', aliases: ['老鲍'] },
];

test('findPresentCharacters matches by speaker npc', () => {
    const result = P.findPresentCharacters({
        messages: [{ text: '...', npc: 'alice.png' }],
        characters,
    });
    assert.deepEqual(result, { ok: true, present: ['alice.png'] });
});

test('findPresentCharacters matches CJK name and alias substrings', () => {
    const result = P.findPresentCharacters({
        messages: [{ text: '今天小爱和老鲍一起出门。' }],
        characters,
    });
    assert.deepEqual(result, { ok: true, present: ['alice.png', 'bob.png'] });
});

test('findPresentCharacters matches Latin words case-insensitively with boundaries', () => {
    const result = P.findPresentCharacters({
        messages: [{ text: 'alice said hello, then BOB left.' }],
        characters,
    });
    assert.deepEqual(result, { ok: true, present: ['alice.png', 'bob.png'] });

    const notMatched = P.findPresentCharacters({
        messages: [{ text: 'AIs and CATs and alice2 are not matches. Categories too.' }],
        characters,
    });
    assert.deepEqual(notMatched, { ok: true, present: [] });
});

test('findPresentCharacters returns each avatar once and preserves character order', () => {
    const result = P.findPresentCharacters({
        messages: [
            { text: 'Bob sees Alice', npc: 'bob.png' },
            { text: 'Alice again' },
        ],
        characters,
    });
    assert.deepEqual(result, { ok: true, present: ['alice.png', 'bob.png'] });
});

test('findPresentCharacters fails closed on invalid input', () => {
    assert.equal(P.findPresentCharacters(null).ok, false);
    assert.equal(P.findPresentCharacters({ messages: null, characters }).ok, false);
    assert.equal(P.findPresentCharacters({ messages: [{ text: 1 }], characters }).ok, false);
    assert.equal(P.findPresentCharacters({ messages: [], characters: [{ avatar: '', name: 'A' }] }).ok, false);
    assert.equal(P.findPresentCharacters({
        messages: [],
        characters: [{ avatar: 'a', name: 'A', aliases: [1] }],
    }).ok, false);
});
