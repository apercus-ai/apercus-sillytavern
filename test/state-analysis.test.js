'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let A;
let T;
let Presence;
let IL;

before(async () => {
    A = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'state-analysis.mjs')).href);
    T = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'tag-codec.mjs')).href);
    Presence = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'presence.mjs')).href);
    IL = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'injection-lifecycle.mjs')).href);
});

// The whole chat: index = messageid, greeting is floor 0.
function floors(count, makeText = (index) => `第${index}楼的内容`) {
    return Array.from({ length: count }, (_, index) => ({
        messageid: index,
        text: makeText(index),
        role: index % 2 === 0 ? 'assistant' : 'user',
        readable: true,
    }));
}

const lin = { id: 'lin000001', name: '林远山', aliases: ['林叔'], alwaysInject: false };
const grey = { id: 'grey00001', name: '灰袍人', aliases: [], alwaysInject: false };
const zhou = { id: 'zhou00001', name: '周伯', aliases: ['周老头'], alwaysInject: true };

function entry(name, overrides = {}) {
    return {
        name,
        why: '因为旧钥匙被隐瞒而进入戒备阶段',
        whyFrom: [3],
        rel: { kind: '戒备', facts: '用户隐瞒了旧钥匙的下落。' },
        commit: [],
        arc: { moments: [] },
        ...overrides,
    };
}

function block(overrides = {}) {
    return {
        rev: 2,
        why: '旧的原因',
        whyFrom: [1],
        rel: { kind: '信任', facts: '旧的事实。' },
        commit: [{ id: 'A1', text: '旧约定', status: 'open' }],
        arc: { moments: ['旧节点'] },
        ext: { note: '用户手加' },
        ...overrides,
    };
}

function idGen() {
    let count = 0;
    return () => `new00000${++count}`;
}

function apply(overrides = {}) {
    return A.applyStateAnalysisResult({
        characters: [lin],
        blocks: {},
        floors: floors(4),
        window: { start: 0, end: 3 },
        maxCommit: 12,
        generateId: idGen(),
        output: { roster: [], characters: [] },
        ...overrides,
    });
}

function harness(options = {}) {
    const chat = options.chat ?? floors(45);
    const state = {
        epoch: 1,
        characters: options.characters ?? [lin],
        blocks: options.blocks ?? {},
        progress: options.progress ?? null,
        config: { rev: 1, enabled: true, maxCommit: 12, analysisInterval: options.interval ?? 20 },
        requestTokenBudget: Object.hasOwn(options, 'requestTokenBudget')
            ? options.requestTokenBudget
            : 70000,
        analysisProfile: '',
    };
    const log = { requests: [], commits: [], counts: 0 };
    const deps = {
        getFloors: options.getFloors ?? (async () => chat),
        getState: options.getState ?? (async () => structuredClone(state)),
        countRequestTokens: options.countRequestTokens ?? (async () => {
            log.counts += 1;
            return options.count ?? { status: 'ok', accuracy: 'exact', scope: 'request', total: 1000 };
        }),
        requestAnalysis: options.requestAnalysis ?? (async (request) => {
            log.requests.push(request);
            return options.reply
                ? options.reply(request, log.requests.length)
                : { ok: true, text: '{"roster":[],"characters":[]}' };
        }),
        commitState: options.commitState ?? (async ({ base, next }) => {
            log.commits.push({ base, next });
            Object.assign(state, {
                characters: next.characters,
                blocks: next.blocks,
                progress: next.progress,
            });
            return { ok: true };
        }),
        generateId: idGen(),
    };
    return { runner: A.createStateAnalysisRunner(deps), state, log, deps, chat };
}

// First and last floor numbers of what a request read.
function readRange(request) {
    const ids = [...request.messages.at(-1).content.matchAll(/#(\d+)/g)].map((match) => Number(match[1]));
    return [ids[0], ids.at(-1)];
}

test('analysis starts from the earliest floor and is due once a full interval is pending', () => {
    assert.deepEqual(A.planStateAnalysisWindow({ floors: floors(19), progress: null, interval: 20 }), {
        ok: true, start: 0, pending: 19, mismatch: false, due: false, windowSize: 19,
    });
    assert.deepEqual(A.planStateAnalysisWindow({ floors: floors(20), progress: null }), {
        ok: true, start: 0, pending: 20, mismatch: false, due: true, windowSize: 20,
    });
    // A manual run reads whatever is left; its last window may be shorter.
    assert.deepEqual(A.planStateAnalysisWindow({
        floors: floors(19), progress: null, interval: 20, force: true,
    }), { ok: true, start: 0, pending: 19, mismatch: false, due: true, windowSize: 19 });
    assert.deepEqual(A.planStateAnalysisWindow({ floors: [], progress: null, force: true }), {
        ok: true, start: 0, pending: 0, mismatch: false, due: false, windowSize: 0,
    });
});

test('analysis continues after the progress floor while its hash still matches', () => {
    const chat = floors(45);
    const progress = { messageid: 19, hash: T.hashText(chat[19].text) };
    assert.deepEqual(A.planStateAnalysisWindow({ floors: chat, progress, interval: 20 }), {
        ok: true, start: 20, pending: 25, mismatch: false, due: true, windowSize: 20,
    });
    const short = floors(30);
    const shortPlan = A.planStateAnalysisWindow({
        floors: short, progress: { messageid: 19, hash: T.hashText(short[19].text) }, interval: 20,
    });
    assert.deepEqual(shortPlan, {
        ok: true, start: 20, pending: 10, mismatch: false, due: false, windowSize: 10,
    });
});

test('a progress floor that no longer matches is re-read from its own position', () => {
    const chat = floors(45);
    const progress = { messageid: 19, hash: T.hashText('编辑或 swipe 之前的内容') };
    assert.deepEqual(A.planStateAnalysisWindow({ floors: chat, progress, interval: 20 }), {
        ok: true, start: 19, pending: 26, mismatch: true, due: true, windowSize: 20,
    });
    // A floor the analysis may not read is compared by empty text.
    const hidden = floors(45);
    hidden[19].readable = false;
    assert.equal(A.planStateAnalysisWindow({
        floors: hidden, progress: { messageid: 19, hash: T.hashText('') }, interval: 20,
    }).start, 20);
    // Floors after the progress point were deleted: nothing is pending.
    assert.deepEqual(A.planStateAnalysisWindow({ floors: floors(10), progress, interval: 20 }), {
        ok: true, start: 10, pending: 0, mismatch: true, due: false, windowSize: 0,
    });
});

test('window planning fails closed on bad floors, progress and interval', () => {
    assert.equal(A.planStateAnalysisWindow(null).reason, 'input_invalid');
    assert.equal(A.planStateAnalysisWindow({ floors: 'no', progress: null }).reason, 'floors_invalid');
    assert.equal(A.planStateAnalysisWindow({
        floors: [{ messageid: 1, text: 'x', role: 'user', readable: true }], progress: null,
    }).reason, 'floor_0_invalid');
    const noFlag = floors(2);
    delete noFlag[1].readable;
    assert.equal(A.planStateAnalysisWindow({ floors: noFlag, progress: null }).reason, 'floor_1_invalid');
    assert.equal(A.planStateAnalysisWindow({ floors: floors(2), progress: { messageid: 0 } }).reason,
        'progress_invalid');
    for (const interval of [0, 31, 1.5]) {
        assert.equal(A.planStateAnalysisWindow({ floors: floors(2), progress: null, interval }).reason,
            'interval_invalid');
    }
});

test('analysis request carries roster, blocks without rev or ext, full floors and the profile on its own', async () => {
    const long = '字'.repeat(900);
    const chat = floors(4, (index) => (index === 2 ? long : `第${index}楼`));
    chat[1].readable = false;
    chat[1].text = '用户隐藏的内容';
    chat[3].name = '林远山';
    const built = await A.buildStateAnalysisRequest({
        floors: chat,
        characters: [lin, zhou],
        blocks: { lin000001: block() },
        maxCommit: 12,
        analysisProfile: '关系变化优先于日常琐事',
    });
    assert.equal(built.ok, true);
    assert.equal(built.request.messages.length, 3);
    assert.equal(built.request.messages[0].role, 'system');
    assert.match(built.request.messages[0].content, /最多 12 条/);
    assert.equal(built.request.messages[1].role, 'system');
    assert.match(built.request.messages[1].content, /^## 分析画像\n[\s\S]*关系变化优先于日常琐事$/);
    const user = built.request.messages[2];
    assert.equal(user.role, 'user');
    assert.match(user.content, /## 人物名册\n\n林远山 = 林叔\n周伯 = 周老头\n\n## 当前状态/);
    assert.match(user.content, /### 林远山\n\{"why":"旧的原因"/);
    assert.equal(user.content.includes('"rev"'), false);
    assert.equal(user.content.includes('用户手加'), false);
    assert.match(user.content, /#0（assistant）：第0楼/);
    assert.match(user.content, /#1（已隐藏）/);
    assert.equal(user.content.includes('用户隐藏的内容'), false);
    assert.ok(user.content.includes(`#2（assistant）：${long}`));
    assert.match(user.content, /#3 林远山（user）：第3楼/);
    assert.deepEqual(built.snapshot, [
        { messageid: 0, hash: T.hashText('第0楼'), role: 'assistant' },
        { messageid: 1, hash: T.hashText(''), role: 'user' },
        { messageid: 2, hash: T.hashText(long), role: 'assistant' },
        { messageid: 3, hash: T.hashText('第3楼'), role: 'user' },
    ]);
});

test('analysis request omits an empty profile and fails closed on bad input', async () => {
    const build = (overrides) => A.buildStateAnalysisRequest({
        floors: floors(1), characters: [], blocks: {}, maxCommit: 12, ...overrides,
    });
    const bare = await build({});
    assert.equal(bare.ok, true);
    assert.equal(bare.request.messages.length, 2);
    assert.match(bare.request.messages[1].content,
        /## 人物名册\n\n（空）\n\n## 当前状态\n\n（还没有任何人物的状态）/);
    assert.equal((await build({ analysisProfile: ' \n ' })).request.messages.length, 2);
    assert.equal((await build({ floors: [] })).reason, 'floors_invalid');
    assert.equal((await build({ characters: [{ id: 'x' }] })).reason, 'characters_invalid');
    assert.equal((await build({ blocks: null })).reason, 'blocks_invalid');
    assert.equal((await build({ characters: [lin], blocks: { lin000001: { rev: 1 } } })).reason,
        'block_invalid');
    assert.equal((await build({ maxCommit: 13 })).reason, 'max_commit_invalid');
    assert.equal((await build({ analysisProfile: 7 })).reason, 'analysis_profile_invalid');
});

test('an empty window is a normal result: nothing recorded, progress still advances', () => {
    assert.deepEqual(apply(), {
        ok: true,
        characters: [lin],
        blocks: {},
        progress: { messageid: 3, hash: T.hashText('第3楼的内容') },
        rosterOps: [],
        merged: [],
        changes: [],
        touched: [],
    });
});

test('a first write creates the block at rev 1 and assigns commit ids', () => {
    const result = apply({
        output: {
            roster: [{ op: 'new', name: '灰袍人', aliases: ['灰袍'] }],
            characters: [entry('灰袍人', {
                commit: [{ text: '守口如瓶', status: 'open' }, { text: '替人跑腿', status: 'done' }],
                arc: { moments: ['出现 → 被怀疑'] },
            })],
        },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.characters, [
        lin,
        { id: 'new000001', name: '灰袍人', aliases: ['灰袍'], alwaysInject: false },
    ]);
    assert.deepEqual(result.blocks, {
        new000001: {
            rev: 1,
            why: '因为旧钥匙被隐瞒而进入戒备阶段',
            whyFrom: [3],
            rel: { kind: '戒备', facts: '用户隐瞒了旧钥匙的下落。' },
            commit: [
                { id: 'A1', text: '守口如瓶', status: 'open' },
                { id: 'A2', text: '替人跑腿', status: 'done' },
            ],
            arc: { moments: ['出现 → 被怀疑'] },
        },
    });
    assert.deepEqual(result.rosterOps, [{ op: 'new', name: '灰袍人', aliases: ['灰袍'] }]);
    assert.deepEqual(result.changes, [{ id: 'new000001', from: 0, to: 1 }]);
    assert.deepEqual(result.touched, ['new000001']);
});

test('a rewrite keeps known commit ids, adds new ones after them and caps arc moments', () => {
    const moments = Array.from({ length: 7 }, (_, index) => `转折${index}`);
    const result = apply({
        blocks: { lin000001: block() },
        output: {
            roster: [],
            characters: [entry('林叔', {
                commit: [{ id: 'A1', text: '改过的旧约定', status: 'done' }, { text: '新约定', status: 'open' }],
                arc: { moments },
            })],
        },
    });
    assert.equal(result.ok, true);
    const next = result.blocks.lin000001;
    assert.equal(next.rev, 3);
    assert.deepEqual(next.commit, [
        { id: 'A1', text: '改过的旧约定', status: 'done' },
        { id: 'A2', text: '新约定', status: 'open' },
    ]);
    assert.deepEqual(next.arc, { moments: moments.slice(-5) });
    // ext belongs to the user: carried over, never written by the analysis.
    assert.deepEqual(next.ext, { note: '用户手加' });
    assert.deepEqual(result.changes, [{ id: 'lin000001', from: 2, to: 3 }]);
});

test('commit items over maxCommit drop the earliest whole items', () => {
    const many = Array.from({ length: 4 }, (_, index) => ({ text: `约定${index}`, status: 'open' }));
    const result = apply({
        output: { roster: [], characters: [entry('林远山', { commit: many })] },
        maxCommit: 2,
    });
    assert.deepEqual(result.blocks.lin000001.commit, [
        { id: 'A1', text: '约定2', status: 'open' },
        { id: 'A2', text: '约定3', status: 'open' },
    ]);
});

test('a result equal to the old block leaves the block and its rev alone', () => {
    const baseline = block();
    const same = apply({
        blocks: { lin000001: baseline },
        output: {
            roster: [],
            // Same content as the baseline, keys in another order.
            characters: [entry('林远山', {
                why: '旧的原因',
                whyFrom: [1],
                rel: { kind: '信任', facts: '旧的事实。' },
                commit: [{ status: 'open', text: '旧约定', id: 'A1' }],
                arc: { moments: ['旧节点'] },
            })],
        },
    });
    assert.equal(same.ok, true);
    assert.equal(same.blocks.lin000001, baseline);
    assert.deepEqual(same.changes, []);
    assert.deepEqual(same.touched, ['lin000001']);
    assert.equal(same.progress.messageid, 3);
});

test('merging 灰袍人 into 周伯 keeps what matters and moves the user ext keys', () => {
    const result = apply({
        characters: [grey, zhou, lin],
        blocks: {
            grey00001: block({ rev: 1, ext: { disguise: '灰袍' } }),
            zhou00001: block({ rev: 4, ext: { note: '周伯自己的' } }),
        },
        output: {
            roster: [{ op: 'merge', from: '灰袍人', into: '周伯' }],
            characters: [entry('周伯', {
                why: '灰袍人身份揭穿后重新结盟',
                commit: [{ text: '作为灰袍人时答应守口如瓶', status: 'open' }],
            })],
        },
    });
    assert.equal(result.ok, true);
    assert.equal('grey00001' in result.blocks, false);
    assert.equal(result.blocks.zhou00001.rev, 5);
    assert.deepEqual(result.blocks.zhou00001.commit, [
        { id: 'A2', text: '作为灰袍人时答应守口如瓶', status: 'open' },
    ]);
    // The survivor's own keys win; the absorbed block's other keys move over.
    assert.deepEqual(result.blocks.zhou00001.ext, { disguise: '灰袍', note: '周伯自己的' });
    assert.deepEqual(result.merged, [{ fromId: 'grey00001', intoId: 'zhou00001', fromName: '灰袍人' }]);
    assert.deepEqual(result.touched, ['zhou00001', 'grey00001']);
    assert.deepEqual(result.characters.map((character) => character.name), ['周伯', '林远山']);
});

test('a merge must write the survivor when the absorbed character has a block', () => {
    const mergeOnly = { roster: [{ op: 'merge', from: '灰袍人', into: '周伯' }], characters: [] };
    const withBlock = apply({
        characters: [grey, zhou, lin],
        blocks: { grey00001: block() },
        output: mergeOnly,
    });
    assert.deepEqual(withBlock, {
        ok: false, kind: 'invalid_output', reason: 'state_analysis_merge_incomplete', path: 'characters',
    });
    // Nothing to carry: the merge alone is fine and touches both characters.
    const withoutBlock = apply({ characters: [grey, zhou, lin], output: mergeOnly });
    assert.equal(withoutBlock.ok, true);
    assert.deepEqual(withoutBlock.touched, ['grey00001']);
    assert.deepEqual(withoutBlock.characters.map((character) => character.name), ['周伯', '林远山']);
});

test('invalid results are rejected whole and inputs are never mutated', () => {
    assert.deepEqual(apply({ output: { roster: [], characters: [entry('路人甲')] } }), {
        ok: false, kind: 'invalid_output', reason: 'state_analysis_name_unknown', path: 'characters[0].name',
    });
    assert.equal(apply({ generateId: undefined, output: { roster: [{ op: 'new', name: '灰袍人' }], characters: [] } }).reason,
        'roster_id_invalid');
    assert.equal(apply({ output: { roster: [{ op: 'rename', name: 'x' }], characters: [] } }).reason,
        'roster_op_invalid');
    assert.equal(apply({ window: { start: 2, end: 9 } }).reason, 'window_invalid');
    assert.equal(apply({ maxCommit: 13 }).reason, 'max_commit_invalid');

    const characters = [lin, zhou];
    const blocks = { lin000001: block() };
    const output = {
        roster: [{ op: 'merge', from: '林远山', into: '周伯' }],
        characters: [entry('周伯', { commit: [{ text: '新约定', status: 'open' }] })],
    };
    const before = JSON.stringify({ characters, blocks, output });
    assert.equal(apply({ characters, blocks, output }).ok, true);
    assert.equal(JSON.stringify({ characters, blocks, output }), before);
});

test('writeback guard passes only when epoch, roster, source floors and touched revs are unchanged', async () => {
    const chat = floors(4);
    const built = await A.buildStateAnalysisRequest({
        floors: chat, characters: [lin, zhou], blocks: { lin000001: block() }, maxCommit: 12,
    });
    const base = {
        epoch: 3,
        characters: [lin, zhou],
        blocks: { lin000001: block() },
        snapshot: built.snapshot,
        window: { start: 0, end: 3 },
        touched: ['lin000001'],
    };
    const current = () => ({
        epoch: 3,
        characters: [lin, zhou],
        blocks: { lin000001: block() },
        floors: chat,
    });
    assert.deepEqual(await A.guardStateWriteback({ base, current: current() }), { ok: true });

    const reason = async (patch) => {
        const state = current();
        patch(state);
        return (await A.guardStateWriteback({ base, current: state })).reason;
    };
    assert.equal(await reason((state) => { state.editing = true; }), 'user_editing');
    assert.equal(await reason((state) => { state.epoch = 4; }), 'epoch_changed');
    assert.equal(await reason((state) => {
        state.characters = [{ ...zhou, alwaysInject: false }, lin];
    }), 'roster_changed');
    assert.equal(await reason((state) => { state.floors = floors(4, (i) => (i === 2 ? '被编辑' : `第${i}楼的内容`)); }),
        'source_changed');
    assert.equal(await reason((state) => { state.floors = floors(3); }), 'source_changed');
    // The analysis never read a hidden floor, so its text cannot have changed.
    const hiddenChat = floors(4);
    hiddenChat[1].readable = false;
    const hiddenBuilt = await A.buildStateAnalysisRequest({
        floors: hiddenChat, characters: [], blocks: {}, maxCommit: 12,
    });
    const changedHidden = floors(4);
    changedHidden[1].readable = false;
    changedHidden[1].text = '改了也读不到';
    assert.deepEqual(await A.guardStateWriteback({
        base: { ...base, snapshot: hiddenBuilt.snapshot, touched: [] },
        current: { ...current(), floors: changedHidden },
    }), { ok: true });

    assert.equal(await reason((state) => { state.blocks.lin000001 = block({ rev: 3 }); }), 'rev_changed');
    // A character the result writes had no block when the request was built.
    assert.equal((await A.guardStateWriteback({
        base: { ...base, touched: ['lin000001', 'zhou00001'] },
        current: {
            ...current(),
            blocks: { lin000001: block(), zhou00001: block({ rev: 1 }) },
        },
    })).reason, 'rev_changed');
    assert.equal(await reason((state) => { delete state.blocks.lin000001; }), 'rev_changed');
    // A block the result does not touch may change freely.
    assert.deepEqual(await A.guardStateWriteback({
        base: { ...base, touched: ['lin000001'] },
        current: { ...current(), blocks: { lin000001: block(), zhou00001: block({ rev: 9 }) } },
    }), { ok: true });
    // Even an empty result is discarded when its floors moved on.
    assert.equal((await A.guardStateWriteback({
        base: { ...base, touched: [] },
        current: { ...current(), floors: floors(4, () => '全变了') },
    })).reason, 'source_changed');
});

test('automatic analysis catches up N floors per request and leaves a partial interval alone', async () => {
    const { runner, state, log, chat } = harness();
    const first = await runner.run();
    assert.deepEqual(first, {
        ok: true, force: false, start: 0, end: 39, ran: 2, discarded: 0, estimated: false,
        stop: null, kind: null, consecutiveFailures: 0, error: false, progressMismatch: false,
    });
    assert.equal(log.requests.length, 2);
    assert.deepEqual(log.requests.map(readRange), [[0, 19], [20, 39]]);
    assert.equal(log.counts, 2);
    assert.deepEqual(state.progress, { messageid: 39, hash: T.hashText(chat[39].text) });
    // Window 2 was built against the state window 1 wrote.
    assert.deepEqual(log.commits[1].base.blocks, log.commits[0].next.blocks);

    const idle = await runner.run();
    assert.equal(idle.stop, 'nothing_pending');
    assert.equal(idle.consecutiveFailures, 0);
    assert.equal(log.requests.length, 2);

    // Manual: read the remaining 5 floors as one shorter window.
    const manual = await runner.run({ force: true });
    assert.equal(manual.ran, 1);
    assert.equal(manual.end, 44);
    assert.deepEqual(log.requests.map(readRange), [[0, 19], [20, 39], [40, 44]]);
    assert.equal(state.progress.messageid, 44);
});

test('a manual run on a short chat reads everything in one window; nothing is sent when nothing is pending', async () => {
    const short = harness({ chat: floors(7) });
    assert.equal((await short.runner.run()).stop, 'nothing_pending');
    assert.equal((await short.runner.run({ force: true })).ran, 1);
    assert.deepEqual(short.log.requests.map(readRange), [[0, 6]]);

    const empty = harness({ chat: [] });
    assert.equal((await empty.runner.run({ force: true })).stop, 'nothing_pending');
    assert.equal(empty.log.requests.length, 0);
});

test('an invalid answer gets one automatic retry; two stop the chain and pause automatic triggers', async () => {
    const replies = ['这不是 JSON', '{"roster":[],"characters":[]}'];
    const flaky = harness({
        chat: floors(20),
        reply: (request, index) => ({ ok: true, text: replies[index - 1] }),
    });
    const recovered = await flaky.runner.run();
    assert.equal(recovered.ran, 1);
    assert.equal(flaky.log.requests.length, 2);
    assert.equal(flaky.log.commits.length, 1);
    assert.equal(flaky.runner.status().paused, false);

    const broken = harness({ reply: () => ({ ok: true, text: '```json\n{"roster":[],"characters":[{"name":"路人甲"}]}\n```' }) });
    const failed = await broken.runner.run();
    assert.equal(failed.stop, 'failure');
    assert.equal(failed.kind, 'invalid_output');
    assert.equal(failed.ran, 0);
    assert.equal(broken.log.requests.length, 2);
    assert.equal(broken.log.commits.length, 0);
    assert.equal(broken.state.progress, null);
    assert.equal(failed.consecutiveFailures, 1);
    assert.equal(failed.error, false);
    assert.deepEqual(broken.runner.status(), {
        running: false, consecutiveFailures: 1, error: false, paused: true,
    });

    // Automatic triggers are paused: nothing is read, counted or sent.
    const paused = await broken.runner.run();
    assert.deepEqual(paused, {
        ok: true, force: false, start: null, end: null, ran: 0, discarded: 0, estimated: false,
        progressMismatch: false, stop: 'paused', kind: null, consecutiveFailures: 1, error: false,
    });
    assert.equal(broken.log.requests.length, 2);
    assert.equal(broken.log.counts, 1);

    // A manual retry runs the window again; it is invalid again, so it fails again.
    const retried = await broken.runner.run({ force: true });
    assert.equal(retried.stop, 'failure');
    assert.equal(retried.kind, 'invalid_output');
    assert.equal(retried.consecutiveFailures, 2);
    assert.equal(retried.error, false);
    assert.equal(broken.log.requests.length, 4);
    assert.equal(broken.runner.status().paused, true);
    const third = await broken.runner.run({ force: true });
    assert.equal(third.consecutiveFailures, 3);
    assert.equal(third.error, true);
    assert.equal(broken.runner.status().error, true);
});

test('a failed request mid-chain is not resent, stops there and pauses automatic triggers', async () => {
    const chat = floors(45);
    let calls = 0;
    const { runner, state, log } = harness({
        chat,
        reply: () => {
            calls += 1;
            return calls === 2
                ? { ok: false, kind: 'quota_unavailable' }
                : { ok: true, text: '{"roster":[],"characters":[]}' };
        },
    });
    const stopped = await runner.run();
    assert.equal(stopped.ran, 1);
    assert.equal(stopped.end, 19);
    assert.equal(stopped.stop, 'failure');
    assert.equal(stopped.kind, 'request_failed');
    assert.equal(state.progress.messageid, 19);
    assert.equal(stopped.consecutiveFailures, 1);
    // Window 1 succeeded, window 2 failed once: two requests, not three.
    assert.equal(log.requests.length, 2);
    assert.equal(runner.status().paused, true);

    // An automatic run sends nothing while paused.
    const paused = await runner.run();
    assert.equal(paused.stop, 'paused');
    assert.equal(paused.ran, 0);
    assert.equal(log.requests.length, 2);

    // A manual retry reads from the same position and clears the pause.
    const manual = await runner.run({ force: true });
    assert.equal(manual.ran, 2);
    assert.equal(manual.end, 44);
    assert.equal(manual.consecutiveFailures, 0);
    assert.deepEqual(runner.status(), {
        running: false, consecutiveFailures: 0, error: false, paused: false,
    });
    assert.equal(state.progress.messageid, 44);
    assert.equal(log.requests.length, 4);

    // New floors arrive: automatic triggers work again.
    chat.push(...floors(20).map((floor, index) => ({ ...floor, messageid: 45 + index })));
    const next = await runner.run();
    assert.equal(next.stop, null);
    assert.equal(next.force, false);
    assert.equal(next.ran, 1);
    assert.equal(next.end, 64);
    assert.equal(next.consecutiveFailures, 0);
    assert.equal(runner.status().paused, false);
});

test('a failed request sends one request only, leaves progress alone and pauses automatic triggers', async () => {
    const chat = floors(20);
    const calls = { floors: 0, state: 0, counts: 0, requests: 0 };
    const { runner, state } = harness({
        chat,
        getFloors: async () => {
            calls.floors += 1;
            return chat;
        },
        getState: async () => {
            calls.state += 1;
            return {
                epoch: 1,
                characters: [lin],
                blocks: {},
                progress: null,
                config: { rev: 1, enabled: true, maxCommit: 12, analysisInterval: 20 },
                requestTokenBudget: 70000,
                analysisProfile: '',
            };
        },
        countRequestTokens: async () => {
            calls.counts += 1;
            return { status: 'ok', accuracy: 'exact', scope: 'request', total: 1000 };
        },
        reply: () => {
            calls.requests += 1;
            return { ok: false, kind: 'quota_unavailable' };
        },
    });
    const failed = await runner.run();
    assert.equal(failed.stop, 'failure');
    assert.equal(failed.kind, 'request_failed');
    assert.equal(failed.ran, 0);
    assert.equal(failed.consecutiveFailures, 1);
    // One window, one request: a failed request is not resent.
    assert.equal(calls.requests, 1);
    assert.equal(calls.counts, 1);
    assert.equal(state.progress, null);
    assert.equal(runner.status().paused, true);

    // Automatic triggers are paused and touch no dependency at all.
    const before = { ...calls };
    const paused = await runner.run();
    assert.equal(paused.ok, true);
    assert.equal(paused.stop, 'paused');
    assert.equal(paused.ran, 0);
    assert.deepEqual(calls, before);
    assert.equal(runner.status().consecutiveFailures, 1);
});

test('a successful manual retry clears the pause and automatic triggers resume', async () => {
    const chat = floors(40);
    let fail = true;
    const { runner, state, log } = harness({
        chat,
        reply: () => (fail
            ? { ok: false, kind: 'quota_unavailable' }
            : { ok: true, text: '{"roster":[],"characters":[]}' }),
    });
    assert.equal((await runner.run()).kind, 'request_failed');
    assert.equal(runner.status().paused, true);
    assert.equal(log.requests.length, 1);

    fail = false;
    const manual = await runner.run({ force: true });
    assert.equal(manual.ran, 2);
    assert.equal(manual.end, 39);
    assert.equal(manual.consecutiveFailures, 0);
    assert.deepEqual(runner.status(), {
        running: false, consecutiveFailures: 0, error: false, paused: false,
    });

    // Twenty new floors make an automatic run due again; it goes through.
    chat.push(...floors(20).map((floor, index) => ({ ...floor, messageid: 40 + index })));
    const auto = await runner.run();
    assert.equal(auto.stop, null);
    assert.equal(auto.force, false);
    assert.equal(auto.ran, 1);
    assert.equal(auto.end, 59);
    assert.equal(auto.consecutiveFailures, 0);
    assert.equal(state.progress.messageid, 59);
    assert.equal(log.requests.length, 4);
});

test('a manual run that sends nothing or hits an unmet prerequisite clears the pause', async () => {
    // Nothing to read at all: the failure stops the run, a manual click finds
    // nothing pending and lifts the pause so automatic triggers are not stuck.
    let floorsValue = null;
    const broken = harness({ getFloors: async () => floorsValue });
    assert.equal((await broken.runner.run()).kind, 'floors_invalid');
    assert.equal(broken.runner.status().paused, true);
    floorsValue = [];
    const nothing = await broken.runner.run({ force: true });
    assert.equal(nothing.stop, 'nothing_pending');
    assert.equal(broken.runner.status().paused, false);

    // An unmet prerequisite on the manual retry is not a failure either.
    const options = {
        chat: floors(20),
        count: { status: 'ok', accuracy: 'exact', scope: 'request', total: 1000 },
        reply: () => ({ ok: false, kind: 'quota_unavailable' }),
    };
    const unavailable = harness(options);
    assert.equal((await unavailable.runner.run()).kind, 'request_failed');
    assert.equal(unavailable.runner.status().paused, true);
    options.count = { status: 'unavailable', reason: 'tokenizer_unavailable' };
    const manual = await unavailable.runner.run({ force: true });
    assert.equal(manual.stop, 'unavailable');
    assert.equal(manual.kind, 'count_unavailable');
    assert.equal(unavailable.runner.status().paused, false);
    assert.equal(unavailable.runner.status().consecutiveFailures, 1);

    // The count is back: an automatic run goes through again.
    options.count = { status: 'ok', accuracy: 'exact', scope: 'request', total: 1000 };
    options.reply = () => ({ ok: true, text: '{"roster":[],"characters":[]}' });
    const auto = await unavailable.runner.run();
    assert.equal(auto.stop, null);
    assert.equal(auto.ran, 1);
    assert.equal(auto.consecutiveFailures, 0);
    assert.equal(unavailable.runner.status().paused, false);
});

test('a discarded result is not a failure: no retry, chain stops, same floors next time', async () => {
    let commits = 0;
    const { runner, state, log } = harness({
        commitState: async () => {
            commits += 1;
            return { ok: false, pause: false, kind: 'source_changed' };
        },
    });
    const result = await runner.run();
    assert.equal(result.stop, 'discarded');
    assert.equal(result.kind, 'source_changed');
    assert.equal(result.discarded, 1);
    assert.equal(result.ran, 0);
    assert.equal(result.consecutiveFailures, 0);
    assert.equal(log.requests.length, 1);
    assert.equal(commits, 1);
    assert.equal(state.progress, null);

    // A commit that fails for another reason counts as a failure.
    const { runner: failing } = harness({ commitState: async () => ({ ok: false, kind: 'storage_failed' }) });
    const failed = await failing.run();
    assert.equal(failed.stop, 'failure');
    assert.equal(failed.kind, 'storage_failed');
    assert.equal(failed.consecutiveFailures, 1);
});

test('admission needs a whole-request count within the budget', async () => {
    const stuck = (count) => harness({ count });
    for (const [count, kind, stop] of [
        // No count: nothing was sent, so it is not a failure.
        [{ status: 'unavailable', reason: 'tokenizer_unavailable' }, 'count_unavailable', 'unavailable'],
        // A byte estimate or an accuracy the plugin does not know is no count.
        [{ status: 'ok', accuracy: 'rough', total: 10 }, 'count_unavailable', 'unavailable'],
        [{ status: 'ok', accuracy: 'estimate', scope: 'request', total: 10 }, 'count_unavailable', 'unavailable'],
        // A text-only or unscoped count is not a whole-request count, exact or not.
        [{ status: 'ok', accuracy: 'exact', scope: 'text', total: 10 }, 'count_unavailable', 'unavailable'],
        [{ status: 'ok', accuracy: 'approx', scope: 'text', total: 10 }, 'count_unavailable', 'unavailable'],
        [{ status: 'ok', accuracy: 'exact', scope: 'message_text', total: 10 }, 'count_unavailable', 'unavailable'],
        [{ status: 'ok', accuracy: 'exact', total: 10 }, 'count_unavailable', 'unavailable'],
        // The route rejected the rendered request body (over the hard limit):
        // reported as its own unmet prerequisite, not looped as a failure.
        [{ status: 'unavailable', reason: 'invalid_request' }, 'request_too_large', 'unavailable'],
        [{ status: 'ok', accuracy: 'exact', scope: 'request', total: 69000 }, 'over_budget', 'failure'],
    ]) {
        const { runner, log } = stuck(count);
        const result = await runner.run();
        assert.equal(result.stop, stop);
        assert.equal(result.kind, kind);
        assert.equal(log.requests.length, 0);
        assert.equal(log.commits.length, 0);
    }
    // Repeatedly missing the count never reaches the error threshold.
    const blind = harness({ count: { status: 'unavailable' } });
    for (let round = 0; round < 4; round += 1) {
        const result = await blind.runner.run();
        assert.equal(result.stop, 'unavailable');
        assert.equal(result.error, false);
    }
    assert.equal(blind.runner.status().consecutiveFailures, 0);
    const tooLarge = harness({ count: { status: 'unavailable', reason: 'invalid_request' } });
    for (let round = 0; round < 4; round += 1) {
        const result = await tooLarge.runner.run();
        assert.equal(result.kind, 'request_too_large');
        assert.equal(result.stop, 'unavailable');
        assert.equal(result.error, false);
    }
    assert.equal(tooLarge.runner.status().consecutiveFailures, 0);
    assert.equal(tooLarge.log.requests.length, 0);
    // Exactly at the budget (count + 2048 output reserve) is admitted.
    const edge = stuck({ status: 'ok', accuracy: 'exact', scope: 'request', total: 70000 - 2048 });
    assert.equal((await edge.runner.run()).ran, 2);

    // An approximation is admitted too, and used as it is: no coefficient, so
    // exactly at the budget still passes. The run says it was estimated.
    const estimate = stuck({ status: 'ok', accuracy: 'approx', scope: 'request', total: 70000 - 2048 });
    const estimated = await estimate.runner.run();
    assert.equal(estimated.ran, 2);
    assert.equal(estimated.estimated, true);
    const precise = await harness().runner.run();
    assert.equal(precise.ran, 2);
    assert.equal(precise.estimated, false);
    const tooBig = await stuck({ status: 'ok', accuracy: 'approx', scope: 'request', total: 69000 }).runner.run();
    assert.equal(tooBig.kind, 'over_budget');
    assert.equal(tooBig.stop, 'failure');

    // A missing budget is unavailable, and the counter is not even asked.
    const noBudget = harness({ requestTokenBudget: undefined });
    const result = await noBudget.runner.run();
    assert.equal(result.kind, 'count_unavailable');
    assert.equal(result.stop, 'unavailable');
    assert.equal(noBudget.log.counts, 0);
});

test('only one analysis runs at a time', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { runner } = harness({
        chat: floors(20),
        reply: async () => {
            await gate;
            return { ok: true, text: '{"roster":[],"characters":[]}' };
        },
    });
    const running = runner.run({ force: true });
    assert.equal(runner.status().running, true);
    assert.deepEqual(await runner.run(), { ok: false, reason: 'busy' });
    release();
    assert.equal((await running).ran, 1);
    assert.equal(runner.status().running, false);
});

test('state hooks that throw or return unusable state fail the run without a request', async () => {
    const noState = harness({ getState: async () => { throw new Error('storage down'); } });
    assert.equal((await noState.runner.run()).kind, 'state_invalid');
    const noFloors = harness({ getFloors: async () => null });
    assert.equal((await noFloors.runner.run()).kind, 'floors_invalid');
    const badConfig = harness({ characters: [{ id: 'x' }] });
    assert.equal((await badConfig.runner.run()).kind, 'characters_invalid');
    for (const key of ['getFloors', 'getState', 'countRequestTokens', 'requestAnalysis', 'commitState']) {
        const deps = { getFloors() {}, getState() {}, countRequestTokens() {}, requestAnalysis() {}, commitState() {} };
        delete deps[key];
        assert.throws(() => A.createStateAnalysisRunner(deps), TypeError);
    }
    assert.equal(noState.log.requests.length, 0);
});

test('林远山, 灰袍人, 周伯: three analyses, then what a later floor mounts', async () => {
    const replies = [
        // Floors 0-19: 林远山 first appears and gets a block.
        {
            roster: [{ op: 'new', name: '林远山', aliases: ['林叔'] }],
            characters: [entry('林远山', {
                why: '因旧钥匙被隐瞒而戒备',
                commit: [{ text: '不再替用户隐瞒', status: 'open' }],
            })],
        },
        // Floors 20-39: a masked stranger is a character of his own until revealed.
        {
            roster: [{ op: 'new', name: '灰袍人', aliases: ['灰袍'] }],
            characters: [entry('灰袍人', {
                why: '以灰袍人身份替人跑腿',
                commit: [{ text: '对用户守口如瓶', status: 'open' }],
            })],
        },
        // Floors 40-59: revealed to be 周伯; what matters is carried over.
        {
            roster: [{ op: 'merge', from: '灰袍人', into: '周伯' }],
            characters: [entry('周伯', {
                why: '灰袍人身份揭穿后与用户重新结盟',
                whyFrom: [45],
                commit: [
                    { id: 'A1', text: '旧约定', status: 'open' },
                    { text: '作为灰袍人时对用户守口如瓶', status: 'open' },
                ],
            })],
        },
    ];
    const chat = floors(60, (index) => (index === 45 ? '灰袍人摘下面具，原来是周伯。' : `第${index}楼的内容`));
    const { runner, state, log } = harness({
        chat,
        characters: [zhou],
        blocks: { zhou00001: block({ rev: 4, ext: undefined }) },
        reply: (request, index) => ({ ok: true, text: `分析结果：\n${JSON.stringify(replies[index - 1])}` }),
    });

    const result = await runner.run();
    assert.equal(result.ran, 3);
    assert.equal(result.error, false);
    assert.deepEqual(log.requests.map(readRange), [[0, 19], [20, 39], [40, 59]]);
    assert.deepEqual(state.characters, [
        { id: 'zhou00001', name: '周伯', aliases: ['周老头', '灰袍人', '灰袍'], alwaysInject: true },
        { id: 'new000001', name: '林远山', aliases: ['林叔'], alwaysInject: false },
    ]);
    // 灰袍人's block is gone; 周伯's carries what was worth keeping.
    assert.deepEqual(Object.keys(state.blocks), ['zhou00001', 'new000001']);
    assert.equal(state.blocks.zhou00001.rev, 5);
    assert.deepEqual(state.blocks.zhou00001.commit, [
        { id: 'A1', text: '旧约定', status: 'open' },
        { id: 'A2', text: '作为灰袍人时对用户守口如瓶', status: 'open' },
    ]);
    assert.deepEqual(state.blocks.new000001.commit, [
        { id: 'A1', text: '不再替用户隐瞒', status: 'open' },
    ]);
    assert.equal(state.progress.messageid, 59);
    assert.deepEqual(log.commits.map((commit) => commit.base.touched), [
        ['new000001'], ['new000002'], ['zhou00001', 'new000002'],
    ]);
    // The last request still knew 灰袍人 as a character of his own.
    const last = log.requests[2].messages.at(-1).content;
    assert.match(last, /林远山 = 林叔\n灰袍人 = 灰袍\n\n## 当前状态/);
    assert.match(last, /### 灰袍人\n[^\n]*对用户守口如瓶/);
    assert.match(last, /#45（user）：灰袍人摘下面具，原来是周伯。/);

    // A later floor naming either identity mounts 周伯's block, under his id.
    const mounted = Presence.selectStateTargets({
        messages: [{ text: '林叔和灰袍一起进门。', name: 'You' }],
        characters: state.characters,
    });
    assert.deepEqual(mounted, {
        ok: true, present: ['zhou00001', 'new000001'], targets: ['zhou00001', 'new000001'],
    });
    assert.equal(IL.statePromptKey(mounted.targets[0]), 'apercus_state_zhou00001');
});

test('a progress floor that no longer matches is reported once, by the run that re-reads it', async () => {
    const chat = floors(45);
    const progress = { messageid: 19, hash: T.hashText('编辑、删除或错位之前的内容') };
    const { runner, log, state } = harness({ chat, progress });

    // Re-read from the recorded position itself, then carry on from there.
    const result = await runner.run();
    assert.equal(result.progressMismatch, true);
    assert.equal(result.ran, 1);
    assert.deepEqual(log.requests.map(readRange), [[19, 38]]);
    assert.equal(state.progress.messageid, 38);

    const manual = await runner.run({ force: true });
    assert.equal(manual.progressMismatch, false);
    assert.deepEqual(log.requests.map(readRange), [[19, 38], [39, 44]]);

    // Not enough floors to run yet: nothing is re-read, so nothing to report.
    const waiting = harness({
        chat: floors(25), progress: { messageid: 19, hash: T.hashText('旧内容') },
    });
    const idle = await waiting.runner.run();
    assert.equal(idle.stop, 'nothing_pending');
    assert.equal(idle.progressMismatch, false);
});
