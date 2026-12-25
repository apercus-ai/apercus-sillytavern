'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let R;

before(async () => {
    R = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'roster.mjs')).href);
});

const grey = { id: 'grey00001', name: '灰袍人', aliases: [], alwaysInject: false };
const zhou = { id: 'zhou00001', name: '周伯', aliases: ['周老头'], alwaysInject: true };

function idGen() {
    let count = 0;
    return () => `id${String(count += 1).padStart(7, '0')}`;
}

function permutations(list) {
    if (list.length <= 1) return [list];
    return list.flatMap((item, index) => permutations(
        [...list.slice(0, index), ...list.slice(index + 1)],
    ).map((rest) => [item, ...rest]));
}

test('normalizeName folds width, drops zero-width characters, trims and lowercases', () => {
    assert.equal(R.normalizeName('Ａｂｃ１'), 'abc1');
    assert.equal(R.normalizeName('周\u200B伯\uFEFF'), '周伯');
    assert.equal(R.normalizeName('  Bob '), 'bob');
    assert.equal(R.normalizeName(42), '');
    assert.equal(R.normalizeName(null), '');
});

test('validateRosterCharacter applies the name and alias rules', () => {
    assert.deepEqual(R.validateRosterCharacter(grey), { ok: true });
    assert.deepEqual(R.validateRosterCharacter({ id: 'grey00001', name: '灰袍人' }), { ok: true });
    // Stored aliases may be formal names moved by a merge, so they follow the
    // formal-name length cap (1–32), not the 8-character LLM alias cap.
    assert.deepEqual(R.validateRosterCharacter({ id: 'grey00001', name: '灰袍人', aliases: ['一二三四五六七八九'] }), { ok: true });
    const bad = [
        [{ id: 'A1', name: '灰袍人' }, 'roster_id_invalid'],
        [{ id: '', name: '灰袍人' }, 'roster_id_invalid'],
        [{ id: 'grey00001', name: '' }, 'roster_name_invalid'],
        [{ id: 'grey00001', name: '名'.repeat(33) }, 'roster_name_invalid'],
        [{ id: 'grey00001', name: '灰袍人、周伯' }, 'roster_name_invalid'],
        [{ id: 'grey00001', name: '灰袍人', aliases: '灰袍人' }, 'roster_alias_invalid'],
        [{ id: 'grey00001', name: '灰袍人', aliases: ['名'.repeat(33)] }, 'roster_alias_invalid'],
        [{ id: 'grey00001', name: '灰袍人', aliases: ['灰袍人（神秘人）'] }, 'roster_alias_invalid'],
        [{ id: 'grey00001', name: '灰袍人', aliases: ['灰袍', '灰袍'] }, 'roster_alias_duplicate'],
        [{ id: 'grey00001', name: '灰袍人', aliases: ['灰袍人'] }, 'roster_alias_duplicate'],
        [{ id: 'grey00001', name: '灰袍人', alwaysInject: 'yes' }, 'roster_always_inject_invalid'],
        [{ id: 'grey00001', name: '灰袍人', avatar: 'x.png' }, 'roster_character_invalid'],
        [null, 'roster_character_invalid'],
    ];
    for (const [character, reason] of bad) {
        const result = R.validateRosterCharacter(character);
        assert.equal(result.ok, false);
        assert.equal(result.reason, reason);
    }
});

test('validateRoster rejects duplicates and ambiguous names', () => {
    assert.deepEqual(R.validateRoster([grey, zhou]), { ok: true });
    assert.equal(R.validateRoster('no').reason, 'roster_invalid');
    assert.equal(R.validateRoster([grey, { ...zhou, id: grey.id }]).reason, 'roster_id_duplicate');
    assert.equal(R.validateRoster([
        { ...grey, name: 'Alice' },
        { ...zhou, id: 'zhou00002', name: 'ＡＬＩＣＥ', aliases: [] },
    ]).reason, 'roster_name_conflict');
    assert.equal(R.validateRoster([
        { ...grey, name: 'A' },
        { ...zhou, id: 'zhou00002', name: 'B', aliases: ['a'] },
    ]).reason, 'roster_name_conflict');
    assert.equal(R.validateRoster([
        { ...grey, name: 'A', aliases: ['x'] },
        { ...zhou, id: 'zhou00002', name: 'B', aliases: ['x'] },
    ]).reason, 'roster_name_conflict');
});

test('validateRosterOps accepts the three ops and rejects everything else', () => {
    assert.deepEqual(R.validateRosterOps([
        { op: 'new', name: '林远山', aliases: ['林师父'] },
        { op: 'alias', name: '林远山', alias: '林叔' },
        { op: 'merge', from: '灰袍人', into: '周伯' },
    ]), { ok: true });
    const bad = [
        ['no', 'roster_ops_invalid'],
        [[{ op: 'rename', from: '灰袍人', to: '周伯' }], 'roster_op_invalid'],
        [[{ op: 'new', name: '林远山', id: 'x' }], 'roster_op_invalid'],
        [[{ op: 'merge', from: '灰袍人' }], 'roster_op_invalid'],
        [[{ op: 'new', name: '林远山、林师父' }], 'roster_name_invalid'],
        [[{ op: 'alias', name: '林远山', alias: '一二三四五六七八九' }], 'roster_alias_invalid'],
        [[{ op: 'new', name: '林远山', aliases: ['一二三四五六七八九'] }], 'roster_alias_invalid'],
        [[{ op: 'new', name: '林远山', aliases: ['林远山'] }], 'roster_alias_duplicate'],
        [[{ op: 'new', name: '林远山', aliases: ['林师父', '林师父'] }], 'roster_alias_duplicate'],
    ];
    for (const [ops, reason] of bad) {
        const result = R.validateRosterOps(ops);
        assert.equal(result.ok, false);
        assert.equal(result.reason, reason);
    }
});

test('applyRosterOps creates, aliases and merges', () => {
    const created = R.applyRosterOps([grey], [
        { op: 'new', name: '林远山', aliases: ['林师父'] },
    ], { generateId: idGen() });
    assert.equal(created.ok, true);
    assert.deepEqual(created.characters[1], {
        id: 'id0000001', name: '林远山', aliases: ['林师父'], alwaysInject: false,
    });
    assert.equal(created.applied.length, 1);

    // An alias is resolved through an existing alias, not only a formal name.
    const aliased = R.applyRosterOps(created.characters, [
        { op: 'alias', name: '林师父', alias: '林叔' },
    ], { generateId: idGen() });
    assert.deepEqual(aliased.characters[1].aliases, ['林师父', '林叔']);

    const merged = R.applyRosterOps([grey, zhou], [
        { op: 'merge', from: '灰袍人', into: '周伯' },
    ], { generateId: idGen() });
    assert.deepEqual(merged.characters, [{
        id: 'zhou00001', name: '周伯', aliases: ['周老头', '灰袍人'], alwaysInject: true,
    }]);
    assert.deepEqual(merged.merged, [{ fromId: 'grey00001', intoId: 'zhou00001', fromName: '灰袍人' }]);
    assert.deepEqual(merged.applied, [{ op: 'merge', from: '灰袍人', into: '周伯' }]);
});

test('a merged formal name longer than the alias cap stays a valid stored alias', () => {
    const longName = '灰袍人的正式名字真的很长';
    assert.equal(longName.length, 12);
    const long = { id: 'long00001', name: longName, aliases: [], alwaysInject: false };
    const merged = R.applyRosterOps([long, zhou], [
        { op: 'merge', from: longName, into: '周伯' },
    ], { generateId: idGen() });
    assert.equal(merged.ok, true);
    assert.deepEqual(merged.characters, [{
        id: 'zhou00001', name: '周伯', aliases: ['周老头', longName], alwaysInject: true,
    }]);
    assert.deepEqual(R.validateRoster(merged.characters), { ok: true });
});

test('findRosterCharacter resolves formal names and aliases after normalization', () => {
    assert.equal(R.findRosterCharacter([grey, zhou], ' 周伯 '), zhou);
    assert.equal(R.findRosterCharacter([grey, zhou], ' 周老头'), zhou);
    assert.equal(R.findRosterCharacter([grey, zhou], '灰袍人'), grey);
    assert.equal(R.findRosterCharacter([grey, zhou], '林远山'), undefined);
    assert.equal(R.findRosterCharacter(null, '灰袍人'), undefined);
});

test('applyRosterOps fails closed and leaves the inputs untouched', () => {
    const characters = [grey, zhou];
    const ops = [{ op: 'merge', from: '灰袍人', into: '周伯' }];
    const snapshot = structuredClone({ characters, ops });

    const unknown = R.applyRosterOps(characters, [{ op: 'alias', name: '林远山', alias: '林叔' }], { generateId: idGen() });
    assert.deepEqual(unknown, { ok: false, path: 'roster', reason: 'roster_name_unknown' });
    const conflict = R.applyRosterOps(characters, [{ op: 'alias', name: '灰袍人', alias: '周老头' }], { generateId: idGen() });
    assert.deepEqual(conflict, { ok: false, path: 'roster', reason: 'roster_alias_conflict' });
    for (const generateId of [undefined, () => 'grey00001', () => 'A1']) {
        const result = R.applyRosterOps(characters, [{ op: 'new', name: '林远山' }], { generateId });
        assert.deepEqual(result, { ok: false, path: 'roster', reason: 'roster_id_invalid' });
    }
    const invalidRoster = R.applyRosterOps([{ ...grey, name: '' }], ops, { generateId: idGen() });
    assert.equal(invalidRoster.reason, 'roster_name_invalid');

    R.applyRosterOps(characters, ops, { generateId: idGen() });
    assert.deepEqual({ characters, ops }, snapshot);
});

test('applyRosterOps result does not depend on op order and a repeat is a no-op', () => {
    const ops = [
        { op: 'new', name: '周伯' },
        { op: 'new', name: '林远山', aliases: ['林师父'] },
        { op: 'alias', name: '林远山', alias: '林叔' },
        { op: 'merge', from: '灰袍人', into: '周伯' },
        { op: 'alias', name: '灰袍人', alias: '周老头' },
    ];
    const shape = (list) => list
        .map((character) => ({
            name: character.name,
            aliases: [...character.aliases].sort(),
            alwaysInject: character.alwaysInject,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

    const first = R.applyRosterOps([grey], ops, { generateId: idGen() });
    assert.deepEqual(shape(first.characters), [
        { name: '林远山', aliases: ['林叔', '林师父'], alwaysInject: false },
        { name: '周伯', aliases: ['周老头', '灰袍人'], alwaysInject: false },
    ]);
    const orders = permutations(ops);
    assert.equal(orders.length, 120);
    for (const order of orders) {
        const result = R.applyRosterOps([grey], order, { generateId: idGen() });
        assert.equal(result.ok, true);
        assert.deepEqual(shape(result.characters), shape(first.characters));
    }

    const second = R.applyRosterOps(first.characters, ops, { generateId: idGen() });
    assert.deepEqual(second, { ok: true, characters: first.characters, applied: [], merged: [] });
});

test('renderRosterLines writes one line per character', () => {
    assert.equal(R.renderRosterLines([zhou, grey]), '周伯 = 周老头\n灰袍人');
    assert.equal(R.renderRosterLines([]), '');
    assert.equal(R.renderRosterLines(null), '');
});

test('a change that names a merged character lands on the survivor', () => {
    const ops = [
        { op: 'merge', from: '灰袍人', into: '周伯' },
        { op: 'alias', name: '灰袍人', alias: '神秘人' },
        { op: 'new', name: '灰袍人' },
    ];
    const expected = [{
        id: 'zhou00001', name: '周伯', aliases: ['周老头', '灰袍人', '神秘人'], alwaysInject: true,
    }];
    // Ops apply in passes (new, alias, merge), so `applied` is not the listed
    // order, and the already-known name is not created again.
    const merged = R.applyRosterOps([grey, zhou], ops);
    assert.deepEqual(merged, {
        ok: true, characters: expected, applied: [ops[1], ops[0]], merged: [
            { fromId: 'grey00001', intoId: 'zhou00001', fromName: '灰袍人' },
        ],
    });
    // Listed before the merge, the same changes end in the same place.
    assert.deepEqual(R.applyRosterOps([grey, zhou], [ops[1], ops[2], ops[0]]).characters, expected);
});
