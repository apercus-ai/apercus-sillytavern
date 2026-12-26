'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let SI;

before(async () => {
    SI = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'state-injection.mjs')).href);
});

const block = {
    rev: 1,
    why: '刚抵达港城',
    whyFrom: [],
    rel: { kind: '同伴', facts: '一起远行' },
    commit: [{ id: 'A1', text: '午夜前抵达钟楼', status: 'open' }],
    arc: { moments: ['第一次并肩作战'] },
};

test('mounts present characters and alwaysInject characters; hidden floors do not count', () => {
    const characters = [
        { id: 'aaaaaaaa', name: 'Alice', aliases: ['小艾'], alwaysInject: false },
        { id: 'bbbbbbbb', name: 'Bob', aliases: [], alwaysInject: false },
        { id: 'cccccccc', name: 'Carol', aliases: [], alwaysInject: true },
    ];
    const metadata = {
        apercus_memory: { characters },
        apercus_state: {
            blocks: {
                aaaaaaaa: block,
                bbbbbbbb: block,
                cccccccc: block,
            },
        },
    };
    const chat = [
        { name: 'You', is_user: true, mes: '小艾，出发了', is_system: false },
        { name: 'Narrator', mes: 'Bob 站在雨中', is_system: true },
        { name: 'Narrator', mes: '雨还在下', is_system: false },
    ];
    const built = SI.buildStateBlocks({ metadata, chat });
    assert.equal(built.ok, true);
    assert.deepEqual(built.targets, ['aaaaaaaa', 'cccccccc']);
    assert.deepEqual(Object.keys(built.blocks), ['aaaaaaaa', 'cccccccc']);
    assert.match(built.blocks.aaaaaaaa, /变化原因：刚抵达港城/);
    assert.match(built.blocks.aaaaaaaa, /长期约定：\n- 午夜前抵达钟楼（open）/);
});

test('invalid blocks are omitted and malformed input fails closed', () => {
    const built = SI.buildStateBlocks({
        metadata: {
            apercus_memory: { characters: [{ id: 'aaaaaaaa', name: 'Alice', aliases: [], alwaysInject: true }] },
            apercus_state: { blocks: { aaaaaaaa: { why: '' } } },
        },
        chat: [],
    });
    assert.equal(built.ok, true);
    assert.deepEqual(built.blocks, {});
    assert.equal(SI.buildStateBlocks({ metadata: {}, chat: null }).ok, false);
});
