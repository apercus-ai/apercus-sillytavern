'use strict';

// ui/state-panel.mjs 的界面层测试：用极简 DOM 桩（test/helpers/dom-stub.js）
// 驱动真实模块，模型调用与保存都是注入的假钩子。不代表 SillyTavern 实机验收。

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { install, findAll, settle } = require('./helpers/dom-stub');

let SP;
let MP;

before(async () => {
    install();
    const load = (file) => import(pathToFileURL(path.join(__dirname, '..', 'ui', file)).href);
    [SP, MP] = await Promise.all([load('state-panel.mjs'), load('memory/panel-logic.mjs')]);
});

const STATE = 'apercus_state';
const MEMORY = 'apercus_memory';
const UNAVAILABLE = '拿不到完整请求的计数，状态分析没运行。';

function floors(count) {
    return Array.from({ length: count }, (_, index) => ({
        mes: index % 2 === 0 ? `周伯说了第 ${index} 段话。` : `我回了第 ${index} 段话。`,
        is_user: index % 2 === 1,
        name: index % 2 === 1 ? '我' : '周伯',
    }));
}

function character(overrides = {}) {
    return { id: 'zhou00001', name: '周伯', aliases: ['周老头'], alwaysInject: true, ...overrides };
}

function container(overrides = {}) {
    return {
        schema: 1,
        epoch: 0,
        blocks: {},
        recentDiffs: [],
        previous: null,
        history: [],
        config: { rev: 1, enabled: true, maxCommit: 12, analysisInterval: 20 },
        progress: null,
        ...overrides,
    };
}

// The stored state of a chat whose analysis stopped at floor 5 before that
// floor was edited.
const mismatched = () => ({
    [STATE]: container({ progress: { messageid: 5, hash: '0000000000000000' } }),
});

// A result the model might return that changes no block.
const EMPTY_RESULT = { ok: true, text: '分析结果：{"roster":[],"characters":[]}' };

// What the panel sees and does: the chat's metadata, its floors and a log of
// every hook call. `count` and `reply` stand in for the gateway.
function worldOf(options = {}) {
    return {
        metadata: options.metadata === undefined ? {} : options.metadata,
        chat: options.chat || [],
        chatKey: options.chatKey || 'group|chat-a',
        entries: [],
        budget: undefined,
        profile: '',
        saves: 0,
        saveError: null,
        toasts: [],
        counts: 0,
        requests: 0,
        count: null,
        reply: null,
        ...options,
    };
}

function mount(world) {
    const panel = SP.createStatePanel({
        h: (tag, className, text) => {
            const node = document.createElement(tag);
            if (className) node.className = className;
            if (text !== undefined) node.textContent = text;
            return node;
        },
        clear: (node) => { while (node.firstChild) node.removeChild(node.firstChild); },
        toast: (kind, message) => world.toasts.push({ kind, message }),
        getMetadata: () => world.metadata,
        getChat: () => world.chat,
        getChatKey: () => world.chatKey,
        getEntries: () => world.entries,
        getRequestTokenBudget: () => world.budget,
        getAnalysisProfile: () => world.profile,
        writeMetadata: async (operation) => {
            if (!world.metadata || typeof world.metadata !== 'object') {
                return { ok: false, applied: false, reason: 'context_unavailable' };
            }
            if (operation.expectedBase !== undefined) {
                const expected = operation.expectedBase;
                const matches = expected && typeof expected === 'object'
                    && [MEMORY, STATE].every((namespace) => {
                        const had = Object.prototype.hasOwnProperty.call(world.metadata, namespace);
                        const expectedHad = Object.prototype.hasOwnProperty.call(expected, namespace);
                        if (had !== expectedHad) return false;
                        if (!had) return true;
                        return JSON.stringify(world.metadata[namespace]) === JSON.stringify(expected[namespace]);
                    });
                if (!matches) {
                    return {
                        ok: false,
                        applied: false,
                        status: 409,
                        conflict: true,
                        localConflict: true,
                        reason: 'metadata_conflict',
                    };
                }
            }
            const namespaces = typeof operation.namespaces === 'string'
                ? [operation.namespaces]
                : operation.namespaces;
            const draft = {};
            for (const namespace of namespaces) {
                if (world.metadata[namespace] !== undefined) {
                    draft[namespace] = structuredClone(world.metadata[namespace]);
                }
            }
            let value;
            try {
                value = await operation.apply(draft);
            } catch {
                return { ok: false, applied: false, reason: 'apply_failed' };
            }
            if (value && typeof value === 'object' && value.ok === false) {
                return {
                    ok: false,
                    applied: false,
                    reason: typeof value.reason === 'string' ? value.reason : 'apply_failed',
                    value,
                };
            }
            if (value && typeof value === 'object' && value.skipWrite === true) {
                return { ok: true, applied: false, skipped: true, value };
            }
            for (const namespace of namespaces) {
                if (!draft[namespace] || typeof draft[namespace] !== 'object' || Array.isArray(draft[namespace])) {
                    return { ok: false, applied: false, reason: 'patch_invalid' };
                }
            }
            world.saves += 1;
            if (world.saveError) throw world.saveError;
            for (const namespace of namespaces) {
                world.metadata[namespace] = structuredClone(draft[namespace]);
            }
            world.metadata.integrity = `slug-${world.saves}`;
            return { ok: true, applied: true, integrity: world.metadata.integrity, value };
        },
        countRequestTokens: async () => {
            world.counts += 1;
            return world.count ? world.count() : { status: 'unavailable', reason: 'count_source_not_wired' };
        },
        requestAnalysis: async () => {
            world.requests += 1;
            return world.reply ? world.reply() : { ok: false, kind: 'request_path_not_wired' };
        },
    });
    const root = panel.root;
    const byClass = (className) => findAll(root, (node) => node.className === className);
    const byText = (text) => findAll(root, (node) => node.textContent === text);
    // Notes and warnings in document order: state analysis, roster, summary
    // settings, then the two billing hints under their budgets.
    const notes = byClass('ag-note');
    const warnings = byClass('ag-note ag-warn');
    const [analysisLine, rosterNote, summaryNote] = notes;
    const [mismatchLine, rosterError, configError, summaryError] = warnings;
    const [rosterList] = byClass('ag-list');
    const [configForm, summaryForm] = byClass('ag-form');
    const inputOf = (key) => findAll(summaryForm, (node) => node.id === `apercus_memory_${key}`)[0];
    return {
        panel,
        world,
        root,
        analysisLine,
        rosterNote,
        mismatchLine,
        rosterError,
        configError,
        rosterList,
        configForm,
        analyzeButton: byText('立即分析')[0],
        saveRosterButton: byText('保存名册')[0],
        saveConfigButton: byText('保存设置')[0],
        enabledInput: configForm.children[0].children[1],
        intervalInput: configForm.children[1].children[1],
        summaryForm,
        summaryNote,
        summaryError,
        summaryHints: notes.slice(3),
        summaryInput: inputOf,
        saveSummaryButton: byText('保存摘要设置')[0],
        // The three inputs of each roster row, in display order.
        rows: () => rosterList.children.map((item) => {
            const [name, aliases, always] = item.children.map((label) => label.children[1]);
            return { name, aliases, always };
        }),
    };
}

async function click(button) {
    button.click();
    await settle();
}

test('the section shows the analysis line, the roster and the settings, and a render writes nothing', () => {
    const view = mount(worldOf());
    const titles = findAll(view.root, (node) => node.tagName === 'H5').map((node) => node.textContent);
    assert.deepEqual(titles, ['长期状态', '人物名册', '摘要设置']);
    assert.equal(view.analysisLine.textContent, '尚未分析。');
    assert.equal(view.mismatchLine.hidden, true);
    assert.equal(view.rosterNote.textContent, '当前聊天还没有人物名册；人物由状态分析建立。');
    assert.equal(view.rosterList.children.length, 0);
    assert.equal(view.saveRosterButton.disabled, true);
    // Documented defaults come from the chat, or from the schema when unset.
    assert.equal(view.enabledInput.checked, true);
    assert.equal(view.intervalInput.value, '20');
    assert.equal(view.configForm.hidden, false);
    assert.equal(view.world.saves, 0);
    assert.deepEqual(view.world.metadata, {});
});

test('generations under the interval ask for nothing and send nothing', async () => {
    const view = mount(worldOf({ chat: floors(19) }));
    await view.panel.afterGeneration();
    await view.panel.afterGeneration();
    assert.equal(view.analysisLine.textContent, '尚未分析。');
    assert.equal(view.world.counts, 0);
    assert.equal(view.world.requests, 0);
    assert.deepEqual(view.world.metadata, {});
});

test('once the interval is reached the run stops at the missing count, says so, and is not a failure', async () => {
    const view = mount(worldOf({ chat: floors(20), budget: 70000 }));
    await view.panel.afterGeneration();
    // The count was asked for; no request went out and nothing was written.
    assert.equal(view.world.counts, 1);
    assert.equal(view.world.requests, 0);
    assert.equal(view.world.saves, 0);
    assert.deepEqual(view.world.metadata, {});
    assert.equal(view.analysisLine.textContent, `${UNAVAILABLE}尚未分析。`);
    assert.equal(view.analysisLine.classList.contains('ag-warn'), true);
    assert.deepEqual(view.world.toasts, []);

    // Every later generation says the same; it never becomes an error.
    for (let round = 0; round < 4; round += 1) await view.panel.afterGeneration();
    assert.equal(view.analysisLine.textContent, `${UNAVAILABLE}尚未分析。`);
    assert.equal(view.analysisLine.textContent.includes('失败'), false);

    // A stored progress is still shown next to it.
    view.world.metadata = mismatched();
    view.world.chat = floors(30);
    view.panel.refresh();
    await view.panel.afterGeneration();
    assert.equal(view.analysisLine.textContent, `${UNAVAILABLE}已分析到第 5 楼。`);
});

test('the analysis settings are saved into the chat and switch the trigger off', async () => {
    const view = mount(worldOf({ chat: floors(30), budget: 70000 }));
    view.enabledInput.checked = false;
    view.enabledInput.emit('change');
    view.intervalInput.value = '5';
    view.intervalInput.emit('input');
    // What is typed survives a refresh.
    view.panel.refresh();
    assert.equal(view.intervalInput.value, '5');
    assert.equal(view.enabledInput.checked, false);
    await click(view.saveConfigButton);
    assert.equal(view.world.saves, 1);
    assert.deepEqual(view.world.metadata[STATE].config, { rev: 2, enabled: false, maxCommit: 12, analysisInterval: 5 });
    assert.deepEqual(view.world.toasts, [{ kind: 'success', message: '分析设置已保存。' }]);
    // Nothing else is in the chat's metadata besides the route integrity.
    assert.deepEqual(Object.keys(view.world.metadata).sort(), [STATE, 'integrity'].sort());
    assert.equal(view.world.metadata[STATE].progress, null);
    assert.deepEqual(view.world.metadata[STATE].blocks, {});

    // Thirty floors are due, but the user switched it off: nothing is asked.
    await view.panel.afterGeneration();
    assert.equal(view.analysisLine.textContent, '尚未分析。');
    assert.equal(view.world.counts, 0);
    assert.equal(view.world.requests, 0);

    // A bad interval is refused in plain words; nothing is saved.
    view.intervalInput.value = 'abc';
    view.intervalInput.emit('input');
    await click(view.saveConfigButton);
    assert.equal(view.configError.hidden, false);
    assert.equal(view.configError.textContent, '分析间隔要填 1–30 的整数。');
    assert.equal(view.world.saves, 1);
    assert.equal(view.world.metadata[STATE].config.analysisInterval, 5);

    // Back on with an interval of 5: the next generation asks for a count.
    view.intervalInput.value = '5';
    view.intervalInput.emit('input');
    view.enabledInput.checked = true;
    view.enabledInput.emit('change');
    await click(view.saveConfigButton);
    assert.deepEqual(view.world.metadata[STATE].config, { rev: 3, enabled: true, maxCommit: 12, analysisInterval: 5 });
    assert.equal(view.configError.hidden, true);
    await view.panel.afterGeneration();
    assert.equal(view.world.counts, 1);
    assert.equal(view.analysisLine.textContent, `${UNAVAILABLE}尚未分析。`);
});

test('a setting that cannot be written to the chat file stays on screen as unsaved', async () => {
    const view = mount(worldOf());
    view.intervalInput.value = '8';
    view.intervalInput.emit('input');
    view.world.saveError = new Error('disk full');
    await click(view.saveConfigButton);
    assert.equal(view.world.saves, 1);
    assert.equal(view.configError.hidden, false);
    assert.equal(view.configError.textContent, '设置没能写进聊天文件，请重试。');
    assert.deepEqual(view.world.toasts, []);
    // Still unsaved: a refresh keeps what was typed, and a retry saves it.
    view.panel.refresh();
    assert.equal(view.intervalInput.value, '8');
    view.world.saveError = null;
    await click(view.saveConfigButton);
    assert.equal(view.world.saves, 2);
    assert.equal(view.world.metadata[STATE].config.analysisInterval, 8);
    assert.equal(view.world.toasts.length, 1);
});

test('the roster is listed, edits are kept while typing, and saving renames the character in the chat', async () => {
    const world = worldOf({
        metadata: {
            [MEMORY]: {
                entries: [{ id: 'e1' }],
                characters: [character(), character({ id: 'lin000001', name: '林远山', aliases: [], alwaysInject: false })],
            },
        },
    });
    const view = mount(world);
    const [zhou, lin] = view.rows();
    assert.equal(view.rosterList.children.length, 2);
    assert.equal(zhou.name.value, '周伯');
    assert.equal(zhou.aliases.value, '周老头');
    assert.equal(zhou.always.checked, true);
    assert.equal(lin.name.value, '林远山');
    assert.equal(lin.aliases.value, '');
    assert.equal(lin.always.checked, false);
    assert.equal(view.rosterNote.textContent, '共 2 个人物。可以改正式名、增删别称、勾选「始终注入」。');
    assert.equal(view.saveRosterButton.disabled, false);

    zhou.name.value = '周老爷';
    zhou.name.emit('input');
    zhou.aliases.value = ' 周老头、灰袍人 ';
    zhou.aliases.emit('input');
    zhou.always.checked = false;
    zhou.always.emit('change');
    // A refresh while editing keeps what was typed and writes nothing.
    view.panel.refresh();
    assert.equal(view.rows()[0].name.value, '周老爷');
    assert.equal(view.rows()[0].aliases.value, ' 周老头、灰袍人 ');
    assert.equal(view.rows()[0].always.checked, false);
    assert.equal(view.world.saves, 0);

    await click(view.saveRosterButton);
    assert.equal(view.world.saves, 1);
    assert.deepEqual(view.world.metadata[MEMORY].characters, [
        { id: 'zhou00001', name: '周老爷', aliases: ['周老头', '灰袍人'], alwaysInject: false },
        { id: 'lin000001', name: '林远山', aliases: [], alwaysInject: false },
    ]);
    // The rest of the memory data is left alone.
    assert.deepEqual(view.world.metadata[MEMORY].entries, [{ id: 'e1' }]);
    assert.deepEqual(view.world.toasts, [{ kind: 'success', message: '人物名册已保存。' }]);
    assert.equal(view.rosterError.hidden, true);
});

test('an invalid roster edit is not saved and says which row to fix', async () => {
    const view = mount(worldOf({ metadata: { [MEMORY]: { characters: [character()] } } }));
    const before = structuredClone(view.world.metadata);
    const [zhou] = view.rows();
    zhou.aliases.value = '周老头、';
    zhou.aliases.emit('input');
    await click(view.saveRosterButton);
    assert.equal(view.world.saves, 0);
    assert.deepEqual(view.world.metadata, before);
    assert.equal(view.rosterError.hidden, false);
    assert.equal(view.rosterError.textContent, '第 1 行：别称每条 1–32 字，多个用顿号分开，不能留空，未保存。');
    // Typing again clears the message; a valid edit then saves.
    zhou.aliases.value = '周老头、灰袍人';
    zhou.aliases.emit('input');
    assert.equal(view.rosterError.hidden, true);
    await click(view.saveRosterButton);
    assert.equal(view.world.saves, 1);
    assert.deepEqual(view.world.metadata[MEMORY].characters[0].aliases, ['周老头', '灰袍人']);
});

test('a progress floor that no longer matches is reported on its own line and toasted once', async () => {
    // Not due yet: fewer than a full interval is pending, so nothing is said.
    const quiet = mount(worldOf({ metadata: mismatched(), chat: floors(10) }));
    await quiet.panel.afterGeneration();
    assert.equal(quiet.analysisLine.textContent, '已分析到第 5 楼。');
    assert.equal(quiet.mismatchLine.hidden, true);
    assert.deepEqual(quiet.world.toasts, []);

    // Due: the run would re-read from that floor, stops at the missing count,
    // and says so without claiming it already re-analyzed.
    const due = mount(worldOf({ metadata: mismatched(), chat: floors(30) }));
    await due.panel.afterGeneration();
    assert.equal(due.mismatchLine.hidden, false);
    assert.equal(due.mismatchLine.textContent, MP.STATE_MISMATCH_TEXT);
    assert.equal(due.analysisLine.textContent, `${UNAVAILABLE}已分析到第 5 楼。`);
    assert.deepEqual(due.world.toasts, [{ kind: 'warning', message: MP.STATE_MISMATCH_TEXT }]);
    // Later generations keep the line but do not repeat the toast.
    await due.panel.afterGeneration();
    await due.panel.afterGeneration();
    assert.equal(due.mismatchLine.hidden, false);
    assert.equal(due.world.toasts.length, 1);
    // Nothing was analyzed, so the stored progress is still the old one.
    assert.equal(due.world.metadata[STATE].progress.messageid, 5);
    assert.equal(due.world.saves, 0);
});

test('with an exact count and a model answer the analysis runs, saves and clears the mismatch', async () => {
    const view = mount(worldOf({
        metadata: mismatched(),
        chat: floors(30),
        budget: 70000,
        count: () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 10 }),
        reply: () => EMPTY_RESULT,
    }));
    await view.panel.afterGeneration();
    assert.equal(view.world.requests, 1);
    assert.equal(view.world.saves, 1);
    assert.deepEqual(view.world.toasts, [{ kind: 'warning', message: MP.STATE_MISMATCH_DONE_TEXT }]);
    assert.equal(view.mismatchLine.hidden, true);
    // Floors 5 to 24 were read; 5 are pending, under the interval of 20.
    assert.equal(view.analysisLine.textContent, '已分析到第 24 楼。');
    assert.equal(view.analysisLine.classList.contains('ag-warn'), false);
    assert.equal(view.world.metadata[STATE].progress.messageid, 24);
    assert.deepEqual(view.world.metadata[STATE].history, []);

    // The next generation has nothing due: silent.
    await view.panel.afterGeneration();
    assert.equal(view.world.requests, 1);
    assert.equal(view.world.saves, 1);
    assert.equal(view.world.toasts.length, 1);
});

test('an estimate is admitted and the line says so, until an exact count or another chat takes over', async () => {
    const world = worldOf({
        chat: floors(20),
        budget: 70000,
        count: () => ({ status: 'ok', accuracy: 'approx', scope: 'request', total: 10 }),
        reply: () => EMPTY_RESULT,
    });
    const view = mount(world);
    await view.panel.afterGeneration();
    assert.equal(world.requests, 1);
    assert.equal(view.analysisLine.textContent, `已分析到第 19 楼。${MP.STATE_ESTIMATED_TEXT}`);
    // A note, not a warning.
    assert.equal(view.analysisLine.classList.contains('ag-warn'), false);

    // A run with nothing due keeps the note: what was analyzed was estimated.
    await view.panel.afterGeneration();
    assert.equal(view.analysisLine.textContent, `已分析到第 19 楼。${MP.STATE_ESTIMATED_TEXT}`);

    // More floors, now counted exactly: the note goes.
    world.chat = floors(40);
    world.count = () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 10 });
    await view.panel.afterGeneration();
    assert.equal(world.requests, 2);
    assert.equal(view.analysisLine.textContent, '已分析到第 39 楼。');

    // Back to an estimate for the remaining floors, then another chat: the
    // note is not carried over.
    world.chat = floors(60);
    world.count = () => ({ status: 'ok', accuracy: 'approx', scope: 'request', total: 10 });
    await view.panel.afterGeneration();
    assert.equal(view.analysisLine.textContent, `已分析到第 59 楼。${MP.STATE_ESTIMATED_TEXT}`);
    world.metadata = {};
    world.chat = [];
    world.chatKey = 'group|chat-b';
    view.panel.chatChanged();
    assert.equal(view.analysisLine.textContent, '尚未分析。');
});

const REQUEST_FAILED = '状态分析请求没成功（网络错误或网关暂时不可用），这次没有写回。点「立即分析」重试。';

test('a failed request shows its reason at once, pauses automatic triggers and retries from the button', async () => {
    const world = worldOf({
        chat: floors(20),
        budget: 70000,
        count: () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 10 }),
        reply: () => ({ ok: false, kind: 'request_failed' }),
    });
    const view = mount(world);
    await view.panel.afterGeneration();
    // A failed request is not resent: one window, one request.
    assert.equal(world.requests, 1);
    assert.equal(world.counts, 1);
    assert.equal(view.analysisLine.textContent, `${REQUEST_FAILED}尚未分析。`);
    assert.equal(view.analysisLine.classList.contains('ag-warn'), true);
    // A failure is a panel line only.
    assert.deepEqual(world.toasts, []);

    // While paused, later generations send nothing and keep saying why.
    await view.panel.afterGeneration();
    await view.panel.afterGeneration();
    assert.equal(world.requests, 1);
    assert.equal(world.counts, 1);
    assert.equal(view.analysisLine.textContent, `${REQUEST_FAILED}尚未分析。`);

    // The button retries; a second failure counts up in front of the reason.
    await click(view.analyzeButton);
    assert.equal(world.requests, 2);
    assert.equal(view.analysisLine.textContent, `已连续失败 2 次。${REQUEST_FAILED}尚未分析。`);

    // A successful retry writes back and resumes the automatic rhythm.
    world.reply = () => EMPTY_RESULT;
    await click(view.analyzeButton);
    assert.equal(world.requests, 3);
    assert.equal(world.saves, 1);
    assert.equal(world.metadata[STATE].progress.messageid, 19);
    assert.equal(view.analysisLine.textContent, '已分析到第 19 楼。');
    assert.equal(view.analysisLine.classList.contains('ag-warn'), false);

    // Not paused any more: a full interval of new floors runs automatically.
    world.chat = floors(40);
    await view.panel.afterGeneration();
    assert.equal(world.requests, 4);
    assert.equal(view.analysisLine.textContent, '已分析到第 39 楼。');
});

test('the analyze button runs even with the analysis switch off or below the interval', async () => {
    const world = worldOf({
        metadata: { [STATE]: container({ config: { rev: 1, enabled: false, maxCommit: 12, analysisInterval: 20 } }) },
        chat: floors(3),
        budget: 70000,
        count: () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 10 }),
        reply: () => EMPTY_RESULT,
    });
    const view = mount(world);
    assert.equal(view.analyzeButton.textContent, '立即分析');
    assert.equal(view.analyzeButton.type, 'button');
    assert.equal(view.analyzeButton.disabled, false);
    await click(view.analyzeButton);
    // Three floors are under the interval and the switch is off: the manual
    // run still reads all of them in one shorter window.
    assert.equal(world.requests, 1);
    assert.equal(world.saves, 1);
    assert.equal(world.metadata[STATE].progress.messageid, 2);
    assert.equal(view.analysisLine.textContent, '已分析到第 2 楼。');
});

test('the analyze button is disabled while a manual run is in flight', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const world = worldOf({
        chat: floors(20),
        budget: 70000,
        count: () => gate,
        reply: () => EMPTY_RESULT,
    });
    const view = mount(world);
    assert.equal(view.analyzeButton.disabled, false);
    view.analyzeButton.click();
    await settle();
    // The run is waiting for its token count: the line says so and the button is off.
    assert.equal(view.analysisLine.textContent, '状态分析进行中。');
    assert.equal(view.analyzeButton.disabled, true);
    // A click while running does not start a second run.
    view.analyzeButton.click();
    await settle();
    assert.equal(world.counts, 1);
    release({ status: 'ok', accuracy: 'exact', scope: 'request', total: 10 });
    await settle();
    assert.equal(world.requests, 1);
    assert.equal(view.analyzeButton.disabled, false);
    assert.equal(view.analysisLine.textContent, '已分析到第 19 楼。');
});

test('the analyze button with unusable stored data says why nothing ran', async () => {
    const view = mount(worldOf({ metadata: { [STATE]: { schema: 2 } }, chat: floors(20) }));
    assert.equal(view.analysisLine.textContent, '存着的长期状态数据无效，状态分析没运行。');
    await click(view.analyzeButton);
    assert.equal(view.analysisLine.textContent, '长期状态数据无效，状态分析没运行。');
    assert.equal(view.analysisLine.classList.contains('ag-warn'), true);
    assert.equal(view.world.counts, 0);
    assert.equal(view.world.requests, 0);
});

test('unsaved panel edits keep an analysis result from being written', async () => {
    const view = mount(worldOf({
        chat: floors(20),
        budget: 70000,
        count: () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 10 }),
        reply: () => EMPTY_RESULT,
    }));
    // A setting is typed but not saved; the stored setting still has it on.
    view.intervalInput.value = '15';
    view.intervalInput.emit('input');
    await view.panel.afterGeneration();
    assert.equal(view.world.requests, 1);
    // The result was dropped, not saved, and the same floors are read next time.
    assert.equal(view.world.saves, 0);
    assert.equal(view.world.metadata[STATE], undefined);
    assert.equal(view.analysisLine.textContent, '尚未分析。');
    // Saving the setting clears the way. The interval typed was 15, so the
    // first window is floors 0 to 14.
    await click(view.saveConfigButton);
    await view.panel.afterGeneration();
    assert.equal(view.world.requests, 2);
    assert.equal(view.world.metadata[STATE].progress.messageid, 14);
});

test('switching chats drops unsaved edits, what the last run reported and results still in flight', async () => {
    const chatA = { [MEMORY]: { characters: [character()] }, [STATE]: container() };
    const world = worldOf({ metadata: chatA, chat: floors(30) });
    const view = mount(world);
    await view.panel.afterGeneration();
    assert.equal(view.analysisLine.textContent, `${UNAVAILABLE}尚未分析。`);
    view.rows()[0].name.value = '没保存的改名';
    view.rows()[0].name.emit('input');

    // Another chat: the old line, roster and unsaved edit are not shown.
    const chatB = { [STATE]: container() };
    world.metadata = chatB;
    world.chat = [];
    world.chatKey = 'group|chat-b';
    await view.panel.chatChanged();
    assert.equal(view.analysisLine.textContent, '尚未分析。');
    assert.equal(view.rosterNote.textContent, '当前聊天还没有人物名册；人物由状态分析建立。');
    assert.equal('apercus_memory' in chatB, false);
    // The unsaved edit never reached the old chat either.
    assert.deepEqual(chatA[MEMORY].characters, [character()]);
    // Loading a chat moves its epoch on: results built before are discarded.
    assert.equal(chatB[STATE].epoch, 1);

    // A run of chat A that is still waiting is never written into chat B.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    world.count = () => gate;
    world.budget = 70000;
    world.reply = () => EMPTY_RESULT;
    world.metadata = chatA;
    world.chat = floors(30);
    world.chatKey = 'group|chat-a';
    view.panel.refresh();
    const first = view.panel.afterGeneration();
    const second = view.panel.afterGeneration();
    await settle();
    // The first run above had no budget and never reached the counter; this
    // one did. One run at a time: the second concurrent call got nothing.
    assert.equal(world.counts, 1);
    world.metadata = chatB;
    world.chat = [];
    world.chatKey = 'group|chat-b';
    await view.panel.chatChanged();
    const savesAfterLoad = world.saves;
    const epochAfterLoad = chatB[STATE].epoch;
    release({ status: 'ok', accuracy: 'exact', scope: 'request', total: 10 });
    await Promise.all([first, second]);
    assert.equal(world.saves, savesAfterLoad);
    assert.equal(chatB[STATE].progress, null);
    assert.equal(chatB[STATE].epoch, epochAfterLoad);
    assert.equal(view.analysisLine.textContent, '尚未分析。');
    assert.equal(view.mismatchLine.hidden, true);
});

test('without an open chat nothing can be edited and nothing is created', async () => {
    const view = mount(worldOf({ metadata: null }));
    assert.equal(view.analysisLine.textContent, '尚未分析。');
    assert.equal(view.rosterNote.textContent, '当前聊天还没有人物名册；人物由状态分析建立。');
    assert.equal(view.configForm.hidden, true);
    assert.equal(view.saveConfigButton.disabled, true);
    assert.equal(view.saveRosterButton.disabled, true);
    await view.panel.afterGeneration();
    view.panel.chatChanged();
    view.panel.refresh();
    assert.equal(view.world.saves, 0);
    assert.equal(view.world.counts, 0);
});

test('broken stored data is reported and left alone', async () => {
    const brokenState = { [STATE]: { schema: 2 } };
    const state = mount(worldOf({ metadata: brokenState, chat: floors(30) }));
    assert.equal(state.analysisLine.textContent, '存着的长期状态数据无效，状态分析没运行。');
    assert.equal(state.analysisLine.classList.contains('ag-warn'), true);
    assert.equal(state.configForm.hidden, true);
    await state.panel.afterGeneration();
    state.panel.chatChanged();
    assert.deepEqual(brokenState, { [STATE]: { schema: 2 } });
    assert.equal(state.world.counts, 0);

    const brokenRoster = { [MEMORY]: { characters: [{ id: 'x' }] } };
    const roster = mount(worldOf({ metadata: brokenRoster }));
    assert.equal(roster.rosterNote.textContent, '存着的名册数据无效，不能编辑。');
    assert.equal(roster.saveRosterButton.disabled, true);
    assert.equal(roster.rosterList.children.length, 0);
    assert.equal(roster.analysisLine.textContent, '尚未分析。');
});

test('a hook that throws never reaches the host', async () => {
    const view = mount(worldOf({ chat: floors(30) }));
    // The chat cannot be read: the run fails inside and the line says so.
    view.world.chat = 'not a chat';
    await view.panel.afterGeneration();
    assert.equal(view.analysisLine.textContent, '状态分析没成功，没有写回。点「立即分析」重试。尚未分析。');
    assert.deepEqual(view.world.toasts, []);

    // A count hook that throws is no exact count.
    const counted = mount(worldOf({ chat: floors(30), budget: 70000 }));
    counted.world.count = () => { throw new Error('tokenizer broke'); };
    await counted.panel.afterGeneration();
    assert.equal(counted.analysisLine.textContent, `${UNAVAILABLE}尚未分析。`);

    // A chat that cannot be saved after a result: no throw, no success toast.
    const unsaved = mount(worldOf({
        metadata: mismatched(),
        chat: floors(30),
        budget: 70000,
        count: () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 10 }),
        reply: () => EMPTY_RESULT,
    }));
    unsaved.world.saveError = new Error('disk full');
    await unsaved.panel.afterGeneration();
    assert.deepEqual(unsaved.world.toasts.filter((item) => item.kind === 'success'), []);
});

test('an analysis result is discarded locally when memory metadata changes while it awaits its count', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const external = { id: 'new-entry' };
    const view = mount(worldOf({
        metadata: { [STATE]: container() },
        chat: floors(20),
        budget: 70000,
        count: async () => {
            view.world.metadata[MEMORY] = { entries: [external], characters: [] };
            await gate;
            return { status: 'ok', accuracy: 'exact', scope: 'request', total: 10 };
        },
        reply: () => EMPTY_RESULT,
    }));
    const pending = view.panel.afterGeneration();
    await settle();
    release();
    await pending;
    await settle();
    assert.equal(view.world.saves, 0);
    assert.deepEqual(view.world.metadata[MEMORY].entries, [external]);
    assert.equal(view.world.metadata[STATE].progress, null);
    assert.equal(view.world.metadata[STATE].epoch, 0);
});

// ---- 摘要设置 ----

// A valid stored summary config.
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

function edit(view, key, value) {
    const input = view.summaryInput(key);
    if (typeof value === 'boolean') {
        input.checked = value;
        input.emit('change');
    } else {
        input.value = value;
        input.emit('input');
    }
}

test('the summary settings show the documented defaults with the default prompt when the chat has none', () => {
    const view = mount(worldOf());
    assert.equal(view.summaryForm.hidden, false);
    assert.equal(view.saveSummaryButton.disabled, false);
    assert.equal(view.summaryInput('enabled').checked, false);
    assert.equal(view.summaryInput('contextTokenBudget').value, '63000');
    assert.equal(view.summaryInput('requestTokenBudget').value, '70000');
    assert.equal(view.summaryInput('compressionTriggerRatio').value, '0.95');
    assert.equal(view.summaryInput('compressionTargetTokens').value, '40000');
    assert.equal(view.summaryInput('maxInjectMessages').value, '16');
    assert.equal(view.summaryInput('maxInjectTokens').value, '24000');
    assert.equal(view.summaryInput('prompt').value, MP.DEFAULT_SUMMARY_PROMPT);
    assert.ok(view.summaryNote.textContent.includes('还没有摘要设置'));
    // The two billing hints sit right under the budgets they concern.
    const hints = view.summaryHints.map((node) => node.textContent);
    assert.equal(hints.length, 2);
    assert.ok(hints[0].includes('80,000') && hints[0].includes('2×'));
    assert.ok(hints[1].includes('80,000') && hints[1].includes('150,000') && hints[1].includes('50×'));
    // A render writes nothing.
    assert.equal(view.world.saves, 0);
    assert.deepEqual(view.world.metadata, {});
});

test('a stored summary config fills the form; a broken one or no chat closes it', () => {
    const stored = summaryConfig({ rev: 3, enabled: true, requestTokenBudget: 65000, compressionTriggerRatio: 0.9 });
    const view = mount(worldOf({ metadata: { [MEMORY]: { config: stored } } }));
    assert.equal(view.summaryInput('enabled').checked, true);
    assert.equal(view.summaryInput('requestTokenBudget').value, '65000');
    assert.equal(view.summaryInput('compressionTriggerRatio').value, '0.9');
    assert.equal(view.summaryInput('prompt').value, '请把剧情压成事件摘要。');
    assert.ok(view.summaryNote.textContent.includes('只对当前聊天生效'));

    view.world.metadata = { [MEMORY]: { config: summaryConfig({ enabled: 'yes' }) } };
    view.panel.refresh();
    assert.equal(view.summaryForm.hidden, true);
    assert.equal(view.saveSummaryButton.disabled, true);
    assert.ok(view.summaryNote.textContent.includes('无效'));

    view.world.metadata = null;
    view.panel.refresh();
    assert.equal(view.summaryForm.hidden, true);
    assert.equal(view.saveSummaryButton.disabled, true);
    assert.equal(view.world.saves, 0);
});

test('saving the summary settings the first time creates the config, saves the chat and says so', async () => {
    const view = mount(worldOf({ metadata: { [MEMORY]: { characters: [character()] } } }));
    edit(view, 'enabled', true);
    edit(view, 'requestTokenBudget', '65000');
    // What was typed survives a refresh, prompt included.
    view.panel.refresh();
    assert.equal(view.summaryInput('enabled').checked, true);
    assert.equal(view.summaryInput('requestTokenBudget').value, '65000');
    assert.equal(view.summaryInput('prompt').value, MP.DEFAULT_SUMMARY_PROMPT);

    await click(view.saveSummaryButton);
    const stored = view.world.metadata[MEMORY].config;
    assert.equal(stored.schema, 1);
    assert.equal(stored.rev, 1);
    assert.equal(stored.enabled, true);
    assert.equal(stored.requestTokenBudget, 65000);
    // The fields that were not touched were saved from the defaults.
    assert.equal(stored.contextTokenBudget, 63000);
    assert.equal(stored.compressionTriggerRatio, 0.95);
    assert.equal(stored.prompt, MP.DEFAULT_SUMMARY_PROMPT);
    // The rest of the chat's memory is left alone.
    assert.deepEqual(view.world.metadata[MEMORY].characters, [character()]);
    assert.equal(view.world.saves, 1);
    assert.equal(view.summaryError.hidden, true);
    assert.deepEqual(view.world.toasts, [{ kind: 'success', message: '摘要设置已保存。' }]);
    // The form now shows what was saved.
    assert.ok(view.summaryNote.textContent.includes('只对当前聊天生效'));
});

test('saving again moves the rev by one and keeps the settings that were not edited', async () => {
    const view = mount(worldOf({ metadata: { [MEMORY]: { config: summaryConfig({ rev: 4 }) } } }));
    edit(view, 'maxInjectMessages', '20');
    await click(view.saveSummaryButton);
    assert.deepEqual(view.world.metadata[MEMORY].config, summaryConfig({ rev: 5, maxInjectMessages: 20 }));
    assert.equal(view.world.saves, 1);
});

test('a setting that is out of range is named in plain words, and nothing is written', async () => {
    const view = mount(worldOf());
    edit(view, 'contextTokenBudget', '10');
    edit(view, 'prompt', '   ');
    await click(view.saveSummaryButton);
    assert.equal(view.summaryError.hidden, false);
    assert.equal(
        view.summaryError.textContent,
        '正文输入预算要填 1024–262144 的整数；摘要提示词不能为空，也不能超过 12000 字，未保存。',
    );
    assert.deepEqual(view.world.metadata, {});
    assert.equal(view.world.saves, 0);
    assert.deepEqual(view.world.toasts, []);
    // Typing again hides the old complaint.
    edit(view, 'prompt', '提示词');
    assert.equal(view.summaryError.hidden, true);
});

test('a chat that cannot be saved keeps the edits on screen and says so', async () => {
    const view = mount(worldOf({ metadata: { [MEMORY]: { config: summaryConfig() } } }));
    view.world.saveError = new Error('disk full');
    edit(view, 'requestTokenBudget', '60000');
    await click(view.saveSummaryButton);
    assert.ok(view.summaryError.textContent.includes('没能写进聊天文件'));
    assert.equal(view.world.saves, 1);
    assert.equal(view.summaryInput('requestTokenBudget').value, '60000');
    assert.deepEqual(view.world.toasts, []);

    // Retry saves against the unchanged memory config, so the failed attempt
    // did not consume a rev: the saved config is at rev 2.
    view.world.saveError = null;
    await click(view.saveSummaryButton);
    assert.deepEqual(
        view.world.metadata[MEMORY].config,
        summaryConfig({ rev: 2, requestTokenBudget: 60000 }),
    );
    assert.equal(view.world.saves, 2);
    assert.equal(view.summaryError.hidden, true);
});

test('summary settings changed elsewhere since the form was filled are not overwritten', async () => {
    const view = mount(worldOf({ metadata: { [MEMORY]: { config: summaryConfig() } } }));
    // Another writer (the assistant, another tab) saved a new rev in the meantime.
    const elsewhere = summaryConfig({ rev: 2, enabled: true });
    view.world.metadata[MEMORY].config = elsewhere;
    edit(view, 'requestTokenBudget', '60000');
    await click(view.saveSummaryButton);
    assert.ok(view.summaryError.textContent.includes('在别处被改过了'));
    assert.equal(view.world.metadata[MEMORY].config, elsewhere);
    assert.equal(view.world.saves, 0);
});

test('switching chats drops unsaved summary edits', () => {
    const view = mount(worldOf({ chatKey: 'group|chat-a' }));
    edit(view, 'requestTokenBudget', '60000');
    view.world.chatKey = 'group|chat-b';
    view.world.metadata = { [MEMORY]: { config: summaryConfig({ requestTokenBudget: 50000 }) } };
    view.panel.chatChanged();
    assert.equal(view.summaryInput('requestTokenBudget').value, '50000');
});

test('switching chats drops unsaved edits even when no analysis has ever run', () => {
    // Analysis is off in both chats: no run ever happened, so nothing else
    // would notice the switch for the forms.
    const chatA = { [MEMORY]: { characters: [character()] }, [STATE]: container({ config: { rev: 1, enabled: false, maxCommit: 12, analysisInterval: 20 } }) };
    const view = mount(worldOf({ metadata: chatA, chatKey: 'group|chat-a' }));
    view.rows()[0].name.value = '没保存的改名';
    view.rows()[0].name.emit('input');
    view.intervalInput.value = '7';
    view.intervalInput.emit('input');
    edit(view, 'requestTokenBudget', '60000');

    const lin = { id: 'lin000001', name: '林远山', aliases: [], alwaysInject: false };
    const chatB = {
        [MEMORY]: { characters: [lin], config: summaryConfig({ requestTokenBudget: 50000 }) },
        [STATE]: container({ config: { rev: 1, enabled: false, maxCommit: 12, analysisInterval: 9 } }),
    };
    view.world.metadata = chatB;
    view.world.chatKey = 'group|chat-b';
    view.panel.chatChanged();
    assert.equal(view.rows()[0].name.value, '林远山');
    assert.equal(view.intervalInput.value, '9');
    assert.equal(view.summaryInput('requestTokenBudget').value, '50000');
    // The unsaved edits never reached the old chat either.
    assert.deepEqual(chatA[MEMORY].characters, [character()]);
    assert.equal(chatA[STATE].config.analysisInterval, 20);
});

test('analysis settings changed elsewhere since the form was filled are reported and reloaded', async () => {
    const base = { rev: 1, enabled: true, maxCommit: 12, analysisInterval: 20 };
    const view = mount(worldOf({ metadata: { [STATE]: container({ config: base }) } }));
    // Another writer (the assistant) saved a new rev in the meantime.
    const elsewhere = { rev: 2, enabled: false, maxCommit: 6, analysisInterval: 10 };
    view.world.metadata[STATE].config = elsewhere;
    view.intervalInput.value = '5';
    view.intervalInput.emit('input');
    await click(view.saveConfigButton);
    assert.ok(view.configError.textContent.includes('在别处被改过了'));
    assert.equal(view.world.metadata[STATE].config, elsewhere);
    assert.equal(view.world.saves, 0);
    // The form shows what is stored now, not the edit that was not saved.
    assert.equal(view.intervalInput.value, '10');
    assert.equal(view.enabledInput.checked, false);
});
