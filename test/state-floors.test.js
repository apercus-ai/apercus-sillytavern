'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let F;
let TC;

before(async () => {
    F = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'state-floors.mjs')).href);
    TC = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'tag-codec.mjs')).href);
});

function mes(text, overrides = {}) {
    return { mes: text, is_user: false, name: '周伯', ...overrides };
}

// A healthy entry that records the given floors of `chat` as hidden by memory.
function hiddenEntry(chat, messageids, overrides = {}) {
    return {
        id: 'e1',
        status: 'ok',
        rev: 1,
        sources: messageids.map((messageid) => ({
            messageid,
            hash: TC.hashText(chat[messageid].mes),
            role: chat[messageid].is_user ? 'user' : 'assistant',
            hiddenByMemory: true,
        })),
        ...overrides,
    };
}

test('each chat entry is one floor at its own index', () => {
    const chat = [
        mes('船到渡口。'),
        mes('你是谁？', { is_user: true, name: '我' }),
        mes('我叫周伯。'),
    ];
    const built = F.buildStateFloors({ chat });
    assert.equal(built.ok, true);
    assert.deepEqual(built.floors, [
        { messageid: 0, text: '船到渡口。', role: 'assistant', readable: true, name: '周伯' },
        { messageid: 1, text: '你是谁？', role: 'user', readable: true, name: '我' },
        { messageid: 2, text: '我叫周伯。', role: 'assistant', readable: true, name: '周伯' },
    ]);
    // The message objects are not shared with the chat.
    built.floors[0].text = '改了';
    assert.equal(chat[0].mes, '船到渡口。');
});

test('entries the analysis must not read keep their number and lose their text', () => {
    const chat = [
        mes('船到渡口。'),
        mes('用户隐藏的楼层', { is_system: true }),
        mes('运行时忽略的楼层', { extra: { [Symbol.for('ignore')]: true } }),
        mes('工具调用占位', { is_system: true, extra: { tool_invocations: [] } }),
        mes('我叫周伯。'),
    ];
    const built = F.buildStateFloors({ chat, entries: [] });
    assert.deepEqual(built.floors.map((floor) => floor.messageid), [0, 1, 2, 3, 4]);
    assert.deepEqual(built.floors.map((floor) => floor.readable), [true, false, false, false, true]);
    // Hidden text is never kept, not even for hashing.
    assert.deepEqual(built.floors.map((floor) => floor.text), ['船到渡口。', '', '', '', '我叫周伯。']);
    assert.equal(JSON.stringify(built).includes('用户隐藏的楼层'), false);
});

test('floors hidden by memory compression are still read', () => {
    const chat = [
        mes('船到渡口。'),
        mes('这一楼被摘要压掉了', { is_system: true }),
        mes('我叫周伯。'),
    ];
    const built = F.buildStateFloors({ chat, entries: [hiddenEntry(chat, [1])] });
    assert.deepEqual(built.floors[1], {
        messageid: 1, text: '这一楼被摘要压掉了', role: 'assistant', readable: true, name: '周伯',
    });
    // Without a healthy entry saying so, a hidden floor stays unreadable.
    for (const entries of [undefined, null, [], [{ ...hiddenEntry(chat, [1]), status: 'stale' }], [null]]) {
        const plain = F.buildStateFloors({ chat, entries });
        assert.equal(plain.floors[1].readable, false);
        assert.equal(plain.floors[1].text, '');
    }
});

test('a hidden flag counts only where the recorded identity still matches', () => {
    const chat = [
        mes('船到渡口。'),
        mes('换过的内容', { is_system: true }),
        mes('我叫周伯。'),
    ];
    // The entry recorded different text at floor 1: floor 1 stays unreadable.
    const stale = hiddenEntry([mes('x'), mes('原来的内容'), mes('y')], [1]);
    const built = F.buildStateFloors({ chat, entries: [stale] });
    assert.equal(built.floors[1].readable, false);
    assert.equal(built.floors[1].text, '');
    // A source that is not flagged does not make a floor readable either.
    const unflagged = hiddenEntry(chat, [1]);
    unflagged.sources[0].hiddenByMemory = false;
    assert.equal(F.buildStateFloors({ chat, entries: [unflagged] }).floors[1].readable, false);
});

test('sources that moved after a deletion mark the floors they moved to', () => {
    const current = [
        mes('第二楼', { is_system: true }),
        mes('第三楼', { is_system: true }),
    ];
    // The entry recorded these two floors at positions 1 and 2, before floor 0 was deleted.
    const entry = hiddenEntry([mes('已删除'), ...current], [1, 2]);
    const built = F.buildStateFloors({ chat: current, entries: [entry] });
    assert.deepEqual(built.floors.map((floor) => floor.text), ['第二楼', '第三楼']);
});

test('recall tags are removed from the text the analysis reads', () => {
    const chat = [mes(`${TC.RECALL_TAG}船到渡口。${TC.RECALL_TAG}天色晚了。`)];
    const built = F.buildStateFloors({ chat });
    assert.equal(built.floors[0].text, '船到渡口。天色晚了。');
    // The hash of a floor is the hash of that stripped text, as everywhere else.
    assert.equal(TC.hashText(built.floors[0].text), TC.hashText('船到渡口。天色晚了。'));
});

test('odd input fails closed or reads as empty', () => {
    for (const input of [undefined, null, {}, { chat: null }, { chat: 'x' }]) {
        assert.deepEqual(F.buildStateFloors(input), { ok: false, reason: 'chat_invalid' });
    }
    assert.deepEqual(F.buildStateFloors({ chat: [] }), { ok: true, floors: [] });
    assert.deepEqual(F.buildStateFloors({ chat: [mes('一'), null] }), { ok: false, reason: 'message_1_invalid' });
    // Missing text or speaker name is tolerated: an empty floor, no name.
    const built = F.buildStateFloors({ chat: [{}, { mes: 7, name: '' }] });
    assert.deepEqual(built.floors, [
        { messageid: 0, text: '', role: 'assistant', readable: true },
        { messageid: 1, text: '', role: 'assistant', readable: true },
    ]);
});
