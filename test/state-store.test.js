'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let S;
let A;
let F;
let TC;

before(async () => {
    const load = (name) => import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', name)).href);
    [S, A, F, TC] = await Promise.all([
        load('state-store.mjs'), load('state-analysis.mjs'), load('state-floors.mjs'), load('tag-codec.mjs'),
    ]);
});

const STATE = 'apercus_state';
const MEMORY = 'apercus_memory';

function character(overrides = {}) {
    return { id: 'zhou00001', name: '周伯', aliases: ['周老头'], alwaysInject: true, ...overrides };
}

// A block as another writer might leave it.
function block(overrides = {}) {
    return {
        rev: 4,
        why: '别人改过这一条',
        whyFrom: [],
        rel: { kind: '旧识', facts: '多年好友' },
        commit: [],
        arc: { moments: [] },
        ...overrides,
    };
}

function container(overrides = {}) {
    return {
        schema: 1,
        epoch: 0,
        blocks: {},
        recentDiffs: [],
        previous: null,
        history: [],
        config: S.defaultStateConfig(),
        progress: null,
        ...overrides,
    };
}

const ZHOU = {
    name: '周伯',
    why: '守渡口四十年，等一个人',
    whyFrom: [1],
    rel: { kind: '陌生人', facts: '刚在渡口认识' },
    commit: [{ text: '修好那条船', status: 'open' }],
    arc: { moments: ['初见'] },
};
const OUTPUT = { roster: [{ op: 'new', name: '周伯', aliases: ['周老头'] }], characters: [ZHOU] };

function chatOf(count) {
    return Array.from({ length: count }, (_, index) => ({
        mes: index % 2 === 0 ? `周伯说了第 ${index} 段话。` : `我回了第 ${index} 段话。`,
        is_user: index % 2 === 1,
        name: index % 2 === 1 ? '我' : '周伯',
    }));
}

// One window computed for real: the request snapshot, the result, and the
// base and next the runner hands to the commit hook.
async function analyzeWindow(metadata, chat, window, output = OUTPUT) {
    const read = S.readAnalysisContext(metadata, { requestTokenBudget: 70000 });
    assert.equal(read.ok, true);
    const context = read.context;
    const floors = F.buildStateFloors({ chat }).floors;
    const built = await A.buildStateAnalysisRequest({
        floors: floors.slice(window.start, window.end + 1),
        characters: context.characters,
        blocks: context.blocks,
        maxCommit: context.config.maxCommit,
        analysisProfile: context.analysisProfile,
    });
    assert.equal(built.ok, true);
    const next = A.applyStateAnalysisResult({
        characters: context.characters,
        blocks: context.blocks,
        output,
        floors,
        window,
        maxCommit: context.config.maxCommit,
        generateId: S.createStateId,
    });
    assert.equal(next.ok, true);
    return {
        context,
        floors,
        next,
        base: {
            epoch: context.epoch,
            characters: context.characters,
            blocks: context.blocks,
            snapshot: built.snapshot,
            window,
            touched: next.touched,
        },
    };
}

test('reading never creates anything', () => {
    const metadata = {};
    assert.deepEqual(S.readRoster(metadata), { ok: true, characters: [] });
    const read = S.readAnalysisState(metadata);
    assert.equal(read.ok, true);
    assert.deepEqual(read.state, container());
    assert.deepEqual(S.defaultStateConfig(), { rev: 1, enabled: true, maxCommit: 12, analysisInterval: 20 });
    const context = S.readAnalysisContext(metadata, { requestTokenBudget: 70000, analysisProfile: '画像' });
    assert.equal(context.ok, true);
    assert.deepEqual(context.context, {
        epoch: 0,
        characters: [],
        blocks: {},
        progress: null,
        config: S.defaultStateConfig(),
        requestTokenBudget: 70000,
        analysisProfile: '画像',
    });
    assert.equal(S.readAnalysisContext(metadata).context.analysisProfile, '');
    assert.deepEqual(metadata, {});
    // Other memory keys do not make a roster; no chat is an empty roster.
    assert.deepEqual(S.readRoster({ [MEMORY]: { entries: [] } }), { ok: true, characters: [] });
    assert.deepEqual(S.readRoster(null), { ok: true, characters: [] });
});

// A valid stored summary config with any field overridden.
function summaryConfig(overrides = {}) {
    return {
        schema: 1,
        rev: 1,
        enabled: false,
        prompt: '请把剧情压成事件摘要。',
        contextTokenBudget: 63000,
        requestTokenBudget: 70000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000,
        maxInjectMessages: 16,
        maxInjectTokens: 24000,
        ...overrides,
    };
}

// The eight fields a panel or the assistant may write: everything but the
// plugin-owned `schema` and `rev`.
function summaryFields(overrides = {}) {
    const { schema, rev, ...fields } = summaryConfig();
    return { ...fields, ...overrides };
}

test('the request budget is read from a valid summary config, and only as a valid integer', () => {
    const withBudget = (requestTokenBudget) => ({ [MEMORY]: { config: summaryConfig({ requestTokenBudget }) } });
    assert.equal(S.readRequestTokenBudget(withBudget(70000)), 70000);
    assert.equal(S.readRequestTokenBudget(withBudget(1024)), 1024);
    assert.equal(S.readRequestTokenBudget(withBudget(262144)), 262144);
    // 缺失或非法按「没有预算」处理，不伪造上限。
    for (const bad of [undefined, null, '70000', 1023, 262145, 70000.5, 0, -1, NaN, Infinity]) {
        assert.equal(S.readRequestTokenBudget(withBudget(bad)), undefined, String(bad));
    }
    // 预算这一项合法、配置其余部分坏了：同样算没有预算，不拆开来看。
    assert.equal(S.readRequestTokenBudget({ [MEMORY]: { config: { schema: 1, rev: 1, requestTokenBudget: 70000 } } }), undefined);
    assert.equal(S.readRequestTokenBudget({ [MEMORY]: {} }), undefined);
    assert.equal(S.readRequestTokenBudget({ [MEMORY]: { config: null } }), undefined);
    assert.equal(S.readRequestTokenBudget({ [MEMORY]: { entries: [] } }), undefined);
    assert.equal(S.readRequestTokenBudget({}), undefined);
    assert.equal(S.readRequestTokenBudget(null), undefined);
});

test('a stored summary config is validated by its documented shape with native types', () => {
    const stored = summaryConfig();
    assert.deepEqual(S.validateSummaryConfig(stored), { ok: true, config: stored });
    for (const bad of [
        null,
        [],
        'config',
        { ...stored, schema: 2 },
        { ...stored, rev: 0 },
        { ...stored, rev: '1' },
        // 文本形态的数字是坏数据：表单校验会收，存着的形状不收。
        { ...stored, enabled: 'true' },
        { ...stored, requestTokenBudget: '70000' },
        { ...stored, compressionTriggerRatio: '0.95' },
        { ...stored, requestTokenBudget: 1023 },
        { ...stored, contextTokenBudget: 262145 },
        { ...stored, maxInjectMessages: 0 },
        { ...stored, maxInjectTokens: 32001 },
        { ...stored, compressionTriggerRatio: 0 },
        { ...stored, compressionTriggerRatio: NaN },
        { ...stored, compressionTriggerRatio: 1.5 },
        { ...stored, prompt: '' },
        { ...stored, prompt: '   ' },
        { ...stored, prompt: 'x'.repeat(12001) },
    ]) {
        assert.deepEqual(S.validateSummaryConfig(bad), { ok: false, reason: 'config_invalid' }, JSON.stringify(bad).slice(0, 70));
    }
    // 多一个键、少一个键都不行。
    assert.equal(S.validateSummaryConfig({ ...stored, extra: 1 }).ok, false);
    const { prompt, ...withoutPrompt } = stored;
    assert.equal(S.validateSummaryConfig(withoutPrompt).ok, false);
    // 边界值都收：比例的上界、各项上下限、提示词长度。
    assert.equal(S.validateSummaryConfig(summaryConfig({
        compressionTriggerRatio: 1,
        contextTokenBudget: 262144,
        requestTokenBudget: 1024,
        compressionTargetTokens: 262144,
        maxInjectMessages: 32,
        maxInjectTokens: 32000,
        prompt: 'x'.repeat(12000),
    })).ok, true);
});

test('reading the summary config never creates anything and reports bad data', () => {
    assert.deepEqual(S.readSummaryConfig({}), { ok: true, config: null });
    assert.deepEqual(S.readSummaryConfig(null), { ok: true, config: null });
    assert.deepEqual(S.readSummaryConfig({ [MEMORY]: { characters: [character()] } }), { ok: true, config: null });
    const stored = summaryConfig({ rev: 4 });
    assert.deepEqual(S.readSummaryConfig({ [MEMORY]: { config: stored } }), { ok: true, config: stored });
    assert.deepEqual(
        S.readSummaryConfig({ [MEMORY]: { config: summaryConfig({ enabled: 'yes' }) } }),
        { ok: false, reason: 'config_invalid' },
    );
    assert.deepEqual(S.readSummaryConfig({ [MEMORY]: 'bad' }), { ok: false, reason: 'memory_invalid' });
});

test('saving summary settings the first time creates the config with rev 1', () => {
    const metadata = { [MEMORY]: { characters: [character()], entries: [] } };
    const before = structuredClone(metadata);
    // 必须说明「基于没有配置」，并且 8 项给全。
    assert.deepEqual(S.writeSummaryConfig(metadata, summaryFields(), 1), { ok: false, reason: 'rev_changed' });
    assert.deepEqual(S.writeSummaryConfig(metadata, { enabled: true }, null), { ok: false, reason: 'fields_invalid' });
    // schema、rev 和未知键不归调用方写。
    for (const fields of [summaryFields({ schema: 1 }), summaryFields({ rev: 1 }), summaryFields({ extra: 1 }), null]) {
        assert.deepEqual(S.writeSummaryConfig(metadata, fields, null), { ok: false, reason: 'fields_invalid' });
    }
    assert.deepEqual(metadata, before);

    const created = S.writeSummaryConfig(metadata, summaryFields(), null);
    assert.equal(created.ok, true);
    assert.deepEqual(created.config, summaryConfig());
    assert.deepEqual(metadata[MEMORY].config, summaryConfig());
    // 名册、摘要事件等其它键原样保留。
    assert.deepEqual(metadata[MEMORY].characters, before[MEMORY].characters);
    assert.deepEqual(Object.keys(metadata[MEMORY]).sort(), ['characters', 'config', 'entries']);
    // undefined 与 null 同义：都是「基于没有配置」。
    const fresh = {};
    assert.equal(S.writeSummaryConfig(fresh, summaryFields(), undefined).config.rev, 1);
    assert.deepEqual(fresh, { [MEMORY]: { config: summaryConfig() } });
});

test('saving again moves the rev by one, merges over the current config and refuses stale writes', () => {
    const metadata = {};
    S.writeSummaryConfig(metadata, summaryFields(), null);
    // 只改一项：其余沿用现存配置。
    const second = S.writeSummaryConfig(metadata, { requestTokenBudget: 65000 }, 1);
    assert.equal(second.ok, true);
    assert.deepEqual(metadata[MEMORY].config, summaryConfig({ rev: 2, requestTokenBudget: 65000 }));

    // 版本号对不上（另一个写入者刚改过）：不写。
    const snapshot = structuredClone(metadata);
    assert.deepEqual(S.writeSummaryConfig(metadata, { enabled: true }, 1), { ok: false, reason: 'rev_changed' });
    assert.deepEqual(S.writeSummaryConfig(metadata, { enabled: true }, '2'), { ok: false, reason: 'rev_changed' });
    assert.deepEqual(S.writeSummaryConfig(metadata, { enabled: true }, null), { ok: false, reason: 'rev_changed' });
    // 改坏了也不写。
    assert.deepEqual(S.writeSummaryConfig(metadata, { prompt: '' }, 2), { ok: false, reason: 'config_invalid' });
    assert.deepEqual(S.writeSummaryConfig(metadata, { compressionTriggerRatio: 1.5 }, 2), { ok: false, reason: 'config_invalid' });
    assert.deepEqual(metadata, snapshot);

    // 存着的配置本身坏了：不修，也不在它上面写。
    const broken = { [MEMORY]: { config: summaryConfig({ enabled: 'yes' }) } };
    assert.deepEqual(S.writeSummaryConfig(broken, { enabled: true }, 1), { ok: false, reason: 'config_invalid' });
    assert.equal(broken[MEMORY].config.enabled, 'yes');
});

test('what a run reads are copies, so later edits cannot rewrite what the request was built from', () => {
    const metadata = {
        [MEMORY]: { characters: [character()] },
        [STATE]: container({ blocks: { zhou00001: block() } }),
    };
    const { context } = S.readAnalysisContext(metadata);
    metadata[MEMORY].characters[0].name = '改名了';
    metadata[STATE].blocks.zhou00001.rev = 99;
    assert.equal(context.characters[0].name, '周伯');
    assert.equal(context.blocks.zhou00001.rev, 4);
    // The live container is still read as it is now.
    assert.equal(S.readAnalysisState(metadata).state.blocks.zhou00001.rev, 99);
});

test('writing the roster stores the documented shape and leaves the rest of the memory alone', () => {
    const metadata = { [MEMORY]: { entries: [{ id: 'e1' }] } };
    const written = S.writeRoster(metadata, [character(), { id: 'lin000001', name: '林远山' }]);
    assert.equal(written.ok, true);
    assert.deepEqual(metadata[MEMORY].characters, [
        character(),
        { id: 'lin000001', name: '林远山', alwaysInject: false },
    ]);
    assert.deepEqual(metadata[MEMORY].entries, [{ id: 'e1' }]);

    // Stored arrays are copies.
    const aliases = ['周老头'];
    S.writeRoster(metadata, [character({ aliases })]);
    aliases.push('改了');
    assert.deepEqual(metadata[MEMORY].characters[0].aliases, ['周老头']);

    // Fresh metadata gets only the memory key.
    const fresh = {};
    S.writeRoster(fresh, []);
    assert.deepEqual(fresh, { [MEMORY]: { characters: [] } });

    // An invalid roster is reported and nothing is written.
    const before = structuredClone(metadata);
    for (const roster of [null, [character({ id: 'bad' })], [character(), character()], [character({ aliases: ['周老头', '周老头'] })]]) {
        assert.equal(S.writeRoster(metadata, roster).ok, false);
    }
    assert.deepEqual(metadata, before);
    assert.equal(S.writeRoster(null, []).reason, 'metadata_invalid');
    assert.equal(S.writeRoster({ [MEMORY]: 'x' }, []).reason, 'memory_invalid');
});

test('an invalid stored roster or container is reported, not repaired', () => {
    assert.equal(S.readRoster({ [MEMORY]: { characters: 'x' } }).reason, 'roster_invalid');
    assert.equal(S.readRoster({ [MEMORY]: { characters: [character({ name: '' })] } }).ok, false);

    const config = S.defaultStateConfig();
    const broken = [
        [container({ schema: 2 }), 'state_invalid'],
        [container({ epoch: -1 }), 'state_invalid'],
        [container({ history: {} }), 'state_invalid'],
        [container({ extra: 1 }), 'state_invalid'],
        [container({ config: { ...config, enabled: 'yes' } }), 'config_invalid'],
        [container({ progress: { messageid: 3 } }), 'progress_invalid'],
        ['x', 'state_invalid'],
    ];
    for (const [stored, reason] of broken) {
        const metadata = { [STATE]: stored };
        assert.equal(S.readAnalysisState(metadata).reason, reason);
        assert.equal(S.readAnalysisContext(metadata).reason, reason);
        assert.equal(S.writeStateConfig(metadata, { enabled: false }, 1).reason, reason);
        assert.equal(S.bumpStateEpoch(metadata).reason, reason);
        assert.equal(metadata[STATE], stored);
    }
    // A missing progress key means nothing analyzed yet.
    const noProgress = container();
    delete noProgress.progress;
    assert.equal(S.readAnalysisState({ [STATE]: noProgress }).state, noProgress);
    // A broken block stops the analysis before any request.
    const metadata = { [STATE]: container({ blocks: { zhou00001: { rev: 1 } } }) };
    assert.equal(S.readAnalysisContext(metadata).reason, 'block_invalid');
});

test('config writes carry the rev they were based on', () => {
    const metadata = {};
    // The first edit creates the container with the documented defaults.
    const first = S.writeStateConfig(metadata, { analysisInterval: 10 }, 1);
    assert.deepEqual(first, { ok: true, config: { rev: 2, enabled: true, maxCommit: 12, analysisInterval: 10 } });
    assert.deepEqual(metadata[STATE], container({ config: first.config }));
    const second = S.writeStateConfig(metadata, { enabled: false, maxCommit: 5 }, 2);
    assert.equal(second.ok, true);
    assert.deepEqual(metadata[STATE].config, { rev: 3, enabled: false, maxCommit: 5, analysisInterval: 10 });

    // A stale rev, a key that is not editable or a bad value changes nothing.
    const before = structuredClone(metadata);
    assert.equal(S.writeStateConfig(metadata, { enabled: true }, 2).reason, 'rev_changed');
    assert.equal(S.writeStateConfig(metadata, { enabled: true, rev: 9 }, 3).reason, 'fields_invalid');
    const outOfRange = S.writeStateConfig(metadata, { analysisInterval: 31 }, 3);
    assert.equal(outOfRange.ok, false);
    assert.equal(outOfRange.reason, 'state_config_interval_invalid');
    assert.equal(outOfRange.path, 'analysisInterval');
    assert.equal(S.writeStateConfig(metadata, null, 3).reason, 'fields_invalid');
    assert.equal(S.writeStateConfig(metadata, { analysisInterval: 30 }, undefined).reason, 'rev_changed');
    assert.equal(S.writeStateConfig(null, { enabled: true }, 3).reason, 'metadata_invalid');
    assert.deepEqual(metadata, before);
});

test('an analysis result is written with its roster changes, progress and history', async () => {
    const chat = chatOf(4);
    const metadata = {};
    const first = await analyzeWindow(metadata, chat, { start: 0, end: 1 });
    assert.deepEqual(await S.commitAnalysis(metadata, { ...first, at: 111 }), { ok: true });
    const zhou = first.next.characters[0].id;
    const state = metadata[STATE];
    assert.deepEqual(metadata[MEMORY].characters, [
        { id: zhou, name: '周伯', aliases: ['周老头'], alwaysInject: false },
    ]);
    assert.equal(state.blocks[zhou].why, ZHOU.why);
    assert.deepEqual(state.progress, { messageid: 1, hash: TC.hashText(chat[1].mes) });
    assert.deepEqual(state.history, [{ at: 111, id: zhou, kind: 'analyze', from: 0, to: 1 }]);
    assert.equal(state.config.rev, 1);
    assert.equal(state.epoch, 0);

    // The next window: the model named 周伯 again without the commit ids it was
    // given, so that item counts as new and the block moves to rev 2.
    const second = await analyzeWindow(metadata, chat, { start: 2, end: 3 });
    assert.deepEqual(await S.commitAnalysis(metadata, { ...second, at: 222 }), { ok: true });
    assert.equal(metadata[STATE].blocks[zhou].rev, 2);
    assert.deepEqual(metadata[STATE].progress, { messageid: 3, hash: TC.hashText(chat[3].mes) });
    assert.deepEqual(metadata[STATE].history.map((entry) => [entry.at, entry.to]), [[111, 1], [222, 2]]);

    // The same content, ids included, leaves the block and the history alone.
    const stored = metadata[STATE].blocks[zhou];
    const echoed = await analyzeWindow(metadata, chat, { start: 0, end: 1 }, {
        roster: [],
        characters: [{ ...ZHOU, commit: [{ id: stored.commit[0].id, text: '修好那条船', status: 'open' }] }],
    });
    assert.deepEqual(await S.commitAnalysis(metadata, echoed), { ok: true });
    assert.deepEqual(metadata[STATE].blocks[zhou], stored);
    assert.equal(metadata[STATE].history.length, 2);
});

test('history keeps only its last twenty entries', async () => {
    const chat = chatOf(2);
    const metadata = {};
    const created = await analyzeWindow(metadata, chat, { start: 0, end: 1 });
    await S.commitAnalysis(metadata, created);
    const zhou = created.next.characters[0].id;
    metadata[STATE].history = Array.from({ length: 20 }, (_, index) => ({
        at: index, id: zhou, kind: 'apply', from: index, to: index + 1,
    }));
    const changed = await analyzeWindow(metadata, chat, { start: 0, end: 1 }, {
        roster: [], characters: [{ ...ZHOU, why: '船修好了，人还没来' }],
    });
    assert.deepEqual(await S.commitAnalysis(metadata, { ...changed, at: 99 }), { ok: true });
    const history = metadata[STATE].history;
    assert.equal(history.length, 20);
    assert.equal(history[0].at, 1);
    assert.deepEqual(history[19], { at: 99, id: zhou, kind: 'analyze', from: 1, to: 2 });
});

test('a result is dropped when the chat moved on, and nothing is written', async () => {
    const chat = chatOf(4);
    const floorsOf = (messages) => F.buildStateFloors({ chat: messages }).floors;
    const edited = structuredClone(chat);
    edited[1].mes = '用户改了这一楼。';

    const cases = [
        ['user_editing', () => {}, { editing: true }],
        ['source_changed', () => {}, { floors: floorsOf(edited) }],
        ['epoch_changed', (metadata) => S.bumpStateEpoch(metadata), {}],
        ['roster_changed', (metadata) => S.writeRoster(metadata, [character()]), {}],
    ];
    for (const [kind, move, extra] of cases) {
        const metadata = { [STATE]: container() };
        const analyzed = await analyzeWindow(metadata, chat, { start: 0, end: 1 });
        move(metadata);
        const before = structuredClone(metadata);
        assert.deepEqual(await S.commitAnalysis(metadata, { ...analyzed, ...extra }), { ok: false, pause: false, kind });
        assert.deepEqual(metadata, before);
    }
    // Unsaved edits with no container at all create nothing.
    const empty = {};
    const analyzed = await analyzeWindow(empty, chat, { start: 0, end: 1 });
    assert.equal((await S.commitAnalysis(empty, { ...analyzed, editing: true })).kind, 'user_editing');
    assert.deepEqual(empty, {});

    // A block the result touches was edited meanwhile.
    const metadata = {};
    const created = await analyzeWindow(metadata, chat, { start: 0, end: 1 });
    await S.commitAnalysis(metadata, created);
    const again = await analyzeWindow(metadata, chat, { start: 2, end: 3 });
    metadata[STATE].blocks[created.next.characters[0].id].rev += 1;
    const before = structuredClone(metadata);
    assert.equal((await S.commitAnalysis(metadata, again)).kind, 'rev_changed');
    assert.deepEqual(metadata, before);

    // Junk input is dropped too.
    const drop = { ok: false, pause: false, kind: 'state_invalid' };
    assert.deepEqual(await S.commitAnalysis({}, null), drop);
    assert.deepEqual(await S.commitAnalysis(null, {}), drop);
    assert.deepEqual(await S.commitAnalysis({ [STATE]: 'x' }, { base: {}, next: {} }), drop);
    assert.equal((await S.commitAnalysis({}, { base: {}, next: {}, floors: [] })).kind, 'epoch_changed');
});

test('blocks the result did not touch are left as they are now', async () => {
    const chat = chatOf(2);
    const metadata = {};
    const created = await analyzeWindow(metadata, chat, { start: 0, end: 1 });
    await S.commitAnalysis(metadata, created);
    const zhou = created.next.characters[0].id;
    // Another writer adds a character with a block.
    S.writeRoster(metadata, [character({ id: zhou }), { id: 'lin000001', name: '林远山', aliases: [] }]);
    metadata[STATE].blocks.lin000001 = block();
    const changed = await analyzeWindow(metadata, chat, { start: 0, end: 1 }, {
        roster: [], characters: [{ ...ZHOU, why: '船修好了，人还没来' }],
    });
    // The other block is edited again while the request is out.
    metadata[STATE].blocks.lin000001 = block({ rev: 5, why: '又改了一次' });
    assert.deepEqual(await S.commitAnalysis(metadata, changed), { ok: true });
    assert.deepEqual(metadata[STATE].blocks.lin000001, block({ rev: 5, why: '又改了一次' }));
    assert.equal(metadata[STATE].blocks[zhou].why, '船修好了，人还没来');
    assert.deepEqual(metadata[STATE].history.map((entry) => entry.to), [1, 2]);
});

test('a merged character leaves the roster and its block is dropped', async () => {
    const chat = chatOf(2);
    const metadata = {};
    S.writeRoster(metadata, [
        character({ aliases: [] }),
        { id: 'grey00001', name: '灰袍人', aliases: [], alwaysInject: false },
    ]);
    metadata[STATE] = container({ blocks: { grey00001: block({ rev: 2, ext: { mood: 'calm' } }) } });
    const merged = await analyzeWindow(metadata, chat, { start: 0, end: 1 }, {
        roster: [{ op: 'merge', from: '灰袍人', into: '周伯' }],
        characters: [ZHOU],
    });
    assert.deepEqual(await S.commitAnalysis(metadata, merged), { ok: true });
    assert.deepEqual(metadata[MEMORY].characters.map((entry) => entry.name), ['周伯']);
    assert.deepEqual(Object.keys(metadata[STATE].blocks), ['zhou00001']);
    assert.deepEqual(metadata[STATE].blocks.zhou00001.ext, { mood: 'calm' });
});

test('the epoch moves on only when a container exists, and ids are fresh random strings', () => {
    const empty = {};
    assert.deepEqual(S.bumpStateEpoch(empty), { ok: true, epoch: 0 });
    assert.deepEqual(empty, {});
    S.writeStateConfig(empty, { enabled: false }, 1);
    assert.deepEqual(S.bumpStateEpoch(empty), { ok: true, epoch: 1 });
    assert.equal(empty[STATE].epoch, 1);

    assert.match(S.createStateId(), /^[a-z0-9]{16}$/);
    assert.equal(new Set(Array.from({ length: 500 }, () => S.createStateId())).size, 500);
    assert.equal(S.createStateId(() => 0), 'a'.repeat(16));
});
