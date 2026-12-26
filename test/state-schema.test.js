'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let S;
let R;

before(async () => {
    S = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'state-schema.mjs')).href);
    R = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'roster.mjs')).href);
});

function block(overrides = {}) {
    return {
        rev: 1,
        why: 'Seraphina 因用户隐瞒旧钥匙而进入戒备对峙阶段',
        whyFrom: [12],
        rel: { kind: '信任但戒备', facts: '她曾因旧钥匙被隐瞒而受伤；目前只信任用户，但要求用户不再隐瞒重要事情。' },
        commit: [{
            id: 'A1',
            text: '用户答应不再对 Seraphina 隐瞒重要事情',
            status: 'open',
        }],
        arc: { moments: ['发现钥匙被拿走 → 信任破裂'] },
        ext: { current_goal: '查明旧钥匙的下落' },
        ...overrides,
    };
}

function config(overrides = {}) {
    return {
        rev: 1,
        enabled: true,
        maxCommit: 12,
        ...overrides,
    };
}

function profile(overrides = {}) {
    return {
        text: '[preference] 喜欢具体人物名\n[mistake] 不要补写未发生的心理',
        locked: false,
        updatedAt: 1002,
        ...overrides,
    };
}

function profiles(overrides = {}) {
    return {
        schema: 1,
        summaryProfile: profile(),
        analysisProfile: profile({ text: '关系变化优先于日常琐事', updatedAt: 1003 }),
        ...overrides,
    };
}

const seraphina = { id: 'seraph001', name: 'Seraphina', aliases: ['小塞'], alwaysInject: false };
const grey = { id: 'grey00001', name: '灰袍人', aliases: [], alwaysInject: false };
const zhou = { id: 'zhou00001', name: '周伯', aliases: ['周老头'], alwaysInject: true };

// One character's analysis fields, complete.
function item(name, overrides = {}) {
    return {
        name,
        why: '原因变化',
        whyFrom: [13],
        rel: { kind: '陌生', facts: '双方刚刚相遇，尚未建立信任，也没有共同约定。' },
        commit: [],
        arc: { moments: [] },
        ...overrides,
    };
}

test('state schemas export storage, analysis, config and profile contracts', () => {
    assert.deepEqual(S.STATE_BLOCK_SCHEMA.required, [
        'rev', 'why', 'whyFrom', 'rel', 'commit', 'arc',
    ]);
    assert.equal('aliases' in S.STATE_BLOCK_SCHEMA.properties, false);
    assert.deepEqual(S.STATE_ANALYZE_SCHEMA.required, [
        'name', 'why', 'whyFrom', 'rel', 'commit', 'arc',
    ]);
    assert.equal('rev' in S.STATE_ANALYZE_SCHEMA.properties, false);
    assert.equal('ext' in S.STATE_ANALYZE_SCHEMA.properties, false);
    assert.equal(S.STATE_ANALYZE_SCHEMA.properties.commit.items.required.includes('id'), false);
    assert.equal(S.STATE_ANALYZE_SCHEMA.properties.arc.properties.moments.maxItems, undefined);
    assert.deepEqual(S.STATE_ANALYSIS_RESULT_SCHEMA.required, ['roster', 'characters']);
    assert.equal(S.STATE_ANALYSIS_RESULT_SCHEMA.properties.roster.items, R.ROSTER_OP_SCHEMA);
    assert.equal(S.STATE_ANALYSIS_RESULT_SCHEMA.properties.characters.items, S.STATE_ANALYZE_SCHEMA);
    assert.deepEqual(S.STATE_CONFIG_SCHEMA.required, ['rev', 'enabled', 'maxCommit']);
    assert.deepEqual(S.STATE_CONFIG_SCHEMA.properties.analysisInterval, {
        type: 'integer', minimum: 1, maximum: 30, default: 20,
    });
    assert.equal(S.STATE_CONFIG_SCHEMA.properties.maxCommit.default, 12);
    assert.deepEqual(S.PROFILE_SCHEMA.required, ['schema', 'summaryProfile', 'analysisProfile']);
    assert.equal(S.SUMMARY_PROFILE_SCHEMA, S.ANALYSIS_PROFILE_SCHEMA);
    assert.equal('schema' in S.SUMMARY_PROFILE_SCHEMA.properties, false);
    assert.deepEqual(S.STATE_PATCH_SCHEMA.required, [
        'why', 'whyFrom', 'rel', 'commit', 'arc',
    ]);
    assert.equal('aliases' in S.STATE_PATCH_SCHEMA.properties, false);
    assert.equal('rev' in S.STATE_PATCH_SCHEMA.properties, false);
    assert.equal('ext' in S.STATE_PATCH_SCHEMA.properties, true);
});

test('state block, config and profile accept the documented shapes', () => {
    assert.deepEqual(S.validateStateBlock(block()), { ok: true });
    assert.deepEqual(S.validateStateBlock(block({ ext: undefined })), { ok: true });
    assert.deepEqual(S.validateStateConfig(config()), { ok: true });
    assert.deepEqual(S.validateStateConfig(config({ analysisInterval: 20 })), { ok: true });
    assert.deepEqual(S.validateProfile(profile()), { ok: true });
    assert.deepEqual(S.validateProfiles(profiles()), { ok: true });
});

test('state block validates core fields and fixed keys', () => {
    assert.equal(S.validateStateBlock(block({ extra: true })).reason, 'state_block_invalid');
    assert.equal(S.validateStateBlock(block({ rev: 0 })).reason, 'state_rev_invalid');
    assert.equal(S.validateStateBlock(block({ why: '' })).reason, 'why_invalid');
    assert.equal(S.validateStateBlock(block({ why: 'x'.repeat(81) })).reason, 'why_invalid');
    assert.equal(S.validateStateBlock(block({ whyFrom: [-1] })).reason, 'why_from_invalid');
    assert.equal(S.validateStateBlock(block({ whyFrom: [0, 1, 2] })).reason, 'why_from_invalid');
    assert.equal(S.validateStateBlock(block({ rel: null })).reason, 'relation_invalid');
    assert.equal(S.validateStateBlock(block({ rel: { kind: '', facts: 'x' } })).reason, 'relation_kind_invalid');
    assert.equal(S.validateStateBlock(block({ rel: { kind: 'x'.repeat(81), facts: 'x' } })).reason, 'relation_kind_invalid');
    assert.equal(S.validateStateBlock(block({ rel: { kind: 'x', facts: '' } })).reason, 'relation_facts_invalid');
    assert.equal(S.validateStateBlock(block({ rel: { kind: 'x', facts: 'x'.repeat(161) } })).reason, 'relation_facts_invalid');
    assert.equal(S.validateStateBlock(block({ rel: { kind: 'x', facts: 'x', since: 0 } })).reason, 'relation_invalid');
    assert.equal(S.validateStateBlock(block({ rel: { kind: 'x', facts: 'x', note: 'x' } })).reason, 'relation_invalid');
    assert.equal(S.validateStateBlock(block({ arc: { stage: '对峙前夜' } })).reason, 'arc_invalid');
    assert.equal(S.validateStateBlock(block({ arc: { moments: Array(6).fill('m') } })).reason, 'arc_moments_invalid');
    assert.deepEqual(S.validateStateBlock(block({ arc: {} })), { ok: true });
});

test('commit list enforces ids, enums, limits and uniqueness', () => {
    assert.equal(S.validateStateBlock(block({
        commit: [{ id: 'A1', text: 'x', status: 'open', by: 'user' }],
    })).reason, 'commit_item_invalid');
    assert.equal(S.validateStateBlock(block({
        commit: [{ id: 'A1', text: 'x', status: 'done' }],
    })).ok, true);
    assert.equal(S.validateStateBlock(block({
        commit: [
            { id: 'A1', text: 'x', status: 'open' },
            { id: 'A1', text: 'y', status: 'open' },
        ],
    })).reason, 'commit_id_duplicate');
    assert.equal(S.validateStateBlock(block({ commit: Array(13).fill({ id: 'A1', text: 'x', status: 'open' }) })).reason, 'commit_invalid');
});

test('aliases live in the roster, not in state blocks or patches', () => {
    assert.equal(S.validateStateBlock(block({ aliases: ['小塞'] })).reason, 'state_block_invalid');
    assert.equal(S.validateStatePatch({
        why: '原因',
        whyFrom: [13],
        rel: { kind: '信任', facts: '事实' },
        commit: [],
        arc: {},
        aliases: ['小塞'],
    }, block()).reason, 'state_patch_invalid');
});

test('ext is optional and has no default keys or values', () => {
    assert.deepEqual(S.validateStateBlock(block({ ext: undefined })), { ok: true });
    assert.equal(S.validateStateBlock(block({ ext: { 'bad-key': 'x' } })).reason, 'ext_key_invalid');
    assert.equal(S.validateStateBlock(block({ ext: { goal: 'x'.repeat(121) } })).reason, 'ext_value_invalid');
    assert.equal(S.validateStateBlock(block({ ext: null })).reason, 'ext_invalid');
    const ext = {};
    for (let index = 0; index < 13; index += 1) ext[`field_${index}`] = 'x';
    assert.equal(S.validateStateBlock(block({ ext })).reason, 'ext_invalid');
});

test('state analysis output is roster ops plus one complete entry per written character', () => {
    const roster = [seraphina];
    const blocks = { seraph001: block() };

    // Nothing in this window is worth recording.
    assert.deepEqual(S.validateStateAnalysisOutput({ roster: [], characters: [] }, { characters: roster }), {
        ok: true,
    });

    const output = {
        roster: [{ op: 'alias', name: 'Seraphina', alias: '塞小姐' }],
        characters: [item('小塞', {
            commit: [
                { id: 'A1', text: '更新约定', status: 'open' },
                { text: '新约定', status: 'open' },
            ],
            arc: { moments: ['再次相遇 → 戒备加深'] },
        })],
    };
    const applied = R.applyRosterOps(roster, output.roster, { generateId: () => 'unused0001' });
    assert.equal(applied.ok, true);
    assert.deepEqual(S.validateStateAnalysisOutput(output, { characters: applied.characters, blocks }), {
        ok: true,
    });
    // Formal name and alias both resolve; a character without a block starts empty.
    assert.deepEqual(S.validateStateAnalysisOutput(
        { roster: [], characters: [item('Seraphina')] },
        { characters: roster },
    ), { ok: true });

    // A character created in this same result can be written in it.
    const created = {
        roster: [{ op: 'new', name: '灰袍人', aliases: ['灰袍'] }],
        characters: [item('灰袍')],
    };
    const createdApplied = R.applyRosterOps(roster, created.roster, { generateId: () => 'grey00001' });
    assert.deepEqual(S.validateStateAnalysisOutput(created, {
        characters: createdApplied.characters,
        blocks,
    }), { ok: true });
});

test('state analysis output rejects names outside the roster, repeats and bad shapes', () => {
    const roster = [seraphina, zhou];
    const context = { characters: roster, blocks: { seraph001: block() } };
    const run = (characters) => S.validateStateAnalysisOutput({ roster: [], characters }, context);

    assert.deepEqual(run([item('路人甲')]), {
        ok: false, path: 'characters[0].name', reason: 'state_analysis_name_unknown',
    });
    assert.equal(run([item('')]).reason, 'state_analysis_name_invalid');
    assert.equal(run([item('名'.repeat(33))]).reason, 'state_analysis_name_invalid');
    // Alias and formal name of the same character: written twice.
    assert.equal(run([item('Seraphina'), item('小塞')]).reason, 'state_analysis_duplicate');
    assert.equal(run([{ ...item('Seraphina'), aliases: ['x'] }]).reason, 'state_analysis_output_invalid');
    assert.equal(run([{ ...item('Seraphina'), ext: { goal: 'x' } }]).reason, 'state_analysis_output_invalid');
    assert.deepEqual(run([{ ...item('Seraphina'), why: '' }]), {
        ok: false, path: 'characters[0].why', reason: 'why_invalid',
    });
    // Fields are complete, never partial.
    const { commit, ...partial } = item('Seraphina');
    assert.deepEqual(run([partial]), {
        ok: false, path: 'characters[0].commit', reason: 'commit_invalid',
    });

    assert.equal(S.validateStateAnalysisOutput({ roster: [], characters: [] }, {}).reason,
        'state_analysis_output_invalid');
    assert.equal(S.validateStateAnalysisOutput({ roster: [], characters: [] }, null).reason,
        'state_analysis_output_invalid');
    assert.equal(S.validateStateAnalysisOutput({ roster: [] }, { characters: roster }).reason,
        'state_analysis_output_invalid');
    assert.equal(S.validateStateAnalysisOutput({ characters: [] }, { characters: roster }).reason,
        'state_analysis_output_invalid');
    assert.equal(S.validateStateAnalysisOutput({ roster: [], characters: [], extra: 1 }, { characters: roster }).reason,
        'state_analysis_output_invalid');
    assert.deepEqual(S.validateStateAnalysisOutput(
        { roster: [{ op: 'rename', name: 'x' }], characters: [] },
        { characters: roster },
    ), { ok: false, path: 'roster[0].op', reason: 'roster_op_invalid' });
    assert.deepEqual(S.validateStateAnalysisOutput(
        { roster: [], characters: [] },
        { characters: [{ id: 'x', name: 'x' }] },
    ), { ok: false, path: 'characters[0].character.id', reason: 'roster_id_invalid' });
    assert.equal(S.validateStateAnalysisOutput(
        { roster: [], characters: [] },
        { characters: 'no' },
    ).reason, 'state_analysis_output_invalid');
});

test('state analysis output allows new commit ids to be omitted but rejects unknown or duplicate ids', () => {
    const context = { characters: [seraphina], blocks: { seraph001: block() } };
    const output = {
        roster: [],
        characters: [item('Seraphina', {
            commit: [
                { id: 'A1', text: '更新约定', status: 'open' },
                { text: '新约定', status: 'open' },
            ],
        })],
    };
    assert.deepEqual(S.validateStateAnalysisOutput(output, context), { ok: true });
    // No block, so no id can be known.
    assert.deepEqual(S.validateStateAnalysisOutput(output, { characters: [seraphina] }), {
        ok: false, path: 'characters[0].commit[0].id', reason: 'commit_id_unknown',
    });
    assert.deepEqual(S.validateStateAnalysisOutput({
        roster: [],
        characters: [{ ...item('Seraphina'), rev: 2 }],
    }, context), { ok: false, path: 'characters[0]', reason: 'state_analysis_output_invalid' });
    assert.equal(S.validateStateAnalysisOutput({
        ...output,
        characters: [item('Seraphina', { commit: [output.characters[0].commit[0], output.characters[0].commit[0]] })],
    }, context).reason, 'commit_id_duplicate');
    assert.deepEqual(S.validateStateAnalysisOutput({
        ...output,
        characters: [item('Seraphina', { commit: [{ id: 'A9', text: 'x', status: 'open' }] })],
    }, context), { ok: false, path: 'characters[0].commit[0].id', reason: 'commit_id_unknown' });
    // Another character's block does not make an id known here.
    assert.equal(S.validateStateAnalysisOutput(
        { roster: [], characters: [item('周伯', { commit: [{ id: 'A1', text: 'x', status: 'open' }] })] },
        { characters: [seraphina, zhou], blocks: { seraph001: block() }, merged: [] },
    ).reason, 'commit_id_unknown');
});

test('state analysis output accepts more arc moments than a block stores', () => {
    const moments = Array.from({ length: 7 }, (_, index) => `转折${index}`);
    const output = { roster: [], characters: [item('Seraphina', { arc: { moments } })] };
    assert.deepEqual(S.validateStateAnalysisOutput(output, { characters: [seraphina] }), { ok: true });
    // The stored block keeps the cap of five.
    assert.equal(S.validateStateBlock(block({ arc: { moments } })).reason, 'arc_moments_invalid');
    assert.equal(S.validateStateAnalysisOutput(
        { roster: [], characters: [item('Seraphina', { arc: { moments: ['x'.repeat(61)] } })] },
        { characters: [seraphina] },
    ).reason, 'arc_moment_invalid');
});

test('a merge carries the absorbed character state into the survivor in the same output', () => {
    const roster = [grey, zhou, seraphina];
    const mergeOnly = { roster: [{ op: 'merge', from: '灰袍人', into: '周伯' }], characters: [] };
    const applied = R.applyRosterOps(roster, mergeOnly.roster);
    assert.equal(applied.ok, true);
    assert.deepEqual(applied.merged, [{ fromId: 'grey00001', intoId: 'zhou00001', fromName: '灰袍人' }]);
    const context = {
        characters: applied.characters,
        blocks: { grey00001: block(), zhou00001: block({ rev: 4 }), seraph001: block() },
        merged: applied.merged,
    };

    assert.deepEqual(S.validateStateAnalysisOutput({
        roster: mergeOnly.roster,
        characters: [item('周伯', { why: '灰袍人身份揭穿后重新结盟' })],
    }, context), { ok: true });
    // The absorbed name now belongs to the survivor.
    assert.deepEqual(S.validateStateAnalysisOutput({
        roster: mergeOnly.roster,
        characters: [item('灰袍人', { why: '身份揭穿后重新结盟' })],
    }, context), { ok: true });

    // 灰袍人 still holds a block: merging without writing 周伯 loses it.
    assert.deepEqual(S.validateStateAnalysisOutput(mergeOnly, context), {
        ok: false, path: 'characters', reason: 'state_analysis_merge_incomplete',
    });
    // Writing someone else does not count.
    assert.equal(S.validateStateAnalysisOutput(
        { roster: mergeOnly.roster, characters: [item('Seraphina')] },
        context,
    ).reason, 'state_analysis_merge_incomplete');
    // Nothing to carry: the absorbed character had no block.
    assert.deepEqual(S.validateStateAnalysisOutput(mergeOnly, {
        ...context,
        blocks: { zhou00001: block({ rev: 4 }), seraph001: block() },
    }), { ok: true });
});

test('assistant patch can edit every content field but not system fields', () => {
    const patch = {
        why: 'Seraphina 因用户隐瞒旧钥匙而进入戒备对峙阶段',
        whyFrom: [13],
        rel: { kind: '信任但戒备', facts: '她曾因旧钥匙被隐瞒而受伤；目前只信任用户。' },
        commit: [
            { id: 'A1', text: '更新长期约定', status: 'open' },
            { text: '新增长期约定', status: 'open' },
        ],
        arc: { moments: ['发现钥匙被拿走 → 信任破裂'] },
        ext: { current_goal: '查明旧钥匙的下落' },
    };
    assert.deepEqual(S.validateStatePatch(patch, block()), { ok: true });
    assert.equal(S.validateStatePatch({ ...patch, rev: 2 }, block()).reason, 'state_patch_invalid');
    assert.equal(S.validateStatePatch({
        ...patch,
        commit: [{ id: 'A9', text: 'x', status: 'open' }],
    }, block()).reason, 'commit_id_unknown');
    assert.equal(S.validateStatePatch({ ...patch, ext: { 'bad-key': 'x' } }, block()).reason,
        'ext_key_invalid');
    assert.equal(S.validateStatePatch({ ...patch, arc: { moments: Array(6).fill('m') } }, block()).reason,
        'arc_moments_invalid');
});

test('state config enforces ranges and both profiles share one md shape', () => {
    assert.equal(S.validateStateConfig(config({ maxCommit: 13 })).reason, 'state_config_max_commit_invalid');
    assert.equal(S.validateStateConfig(config({ extra: true })).reason, 'state_config_invalid');
    assert.equal(S.validateStateConfig(config({ analysisInterval: 1 })).ok, true);
    assert.equal(S.validateStateConfig(config({ analysisInterval: 30 })).ok, true);
    for (const analysisInterval of [0, 31, 1.5, '20', null]) {
        assert.deepEqual(S.validateStateConfig(config({ analysisInterval })), {
            ok: false, path: 'analysisInterval', reason: 'state_config_interval_invalid',
        });
    }
    assert.equal(S.validateProfile(profile({ text: 'x'.repeat(12001) })).reason, 'profile_text_invalid');
    assert.equal(S.validateProfile(profile({ locked: 1 })).reason, 'profile_locked_invalid');
    assert.equal(S.validateProfile(profile({ updatedAt: -1 })).reason, 'profile_updated_at_invalid');
    assert.equal(S.validateProfile(profile({ schema: 1 })).reason, 'profile_invalid');
    assert.equal(S.validateProfile(profile({ entries: [] })).reason, 'profile_invalid');
    assert.equal(S.validateProfiles(profiles({ schema: 2 })).reason, 'profile_schema_invalid');
    assert.equal(S.validateProfiles(profiles({ summaryProfile: undefined })).reason, 'profile_invalid');
    assert.equal(S.validateProfiles(profiles({ text: 'x' })).reason, 'profiles_invalid');
    assert.deepEqual(S.validateProfiles(profiles({ analysisProfile: profile({ locked: 1 }) })), {
        ok: false, path: 'analysisProfile.locked', reason: 'profile_locked_invalid',
    });
});

test('state progress is null or the last analyzed floor with the hash of its text', () => {
    assert.deepEqual(S.validateStateProgress(null), { ok: true });
    assert.deepEqual(S.validateStateProgress({ messageid: 0, hash: '0123456789abcdef' }), { ok: true });
    assert.deepEqual(S.validateStateProgress({ messageid: 19, hash: '0123456789abcdef' }), { ok: true });
    const bad = [
        undefined,
        19,
        '0123456789abcdef',
        {},
        { messageid: 19 },
        { hash: '0123456789abcdef' },
        { messageid: -1, hash: '0123456789abcdef' },
        { messageid: 1.5, hash: '0123456789abcdef' },
        { messageid: '19', hash: '0123456789abcdef' },
        { messageid: 19, hash: '0123456789ABCDEF' },
        { messageid: 19, hash: '0123456789abcde' },
        { messageid: 19, hash: 'z123456789abcdef' },
        { messageid: 19, hash: 123 },
        { messageid: 19, hash: '0123456789abcdef', extra: 1 },
    ];
    for (const progress of bad) {
        assert.deepEqual(S.validateStateProgress(progress), {
            ok: false, path: 'progress', reason: 'state_progress_invalid',
        });
    }
});
