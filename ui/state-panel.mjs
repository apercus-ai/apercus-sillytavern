/**
 * Long-term state section of the memory panel: the analysis status line, the
 * character roster, the analysis settings, and the summary settings of the
 * same chat. Thin DOM glue only; every rule lives in the pure modules under
 * memory/. Nothing here talks to a model or saves a chat by itself: the hooks
 * passed in do.
 *
 * @param {{
 *   h: Function, clear: Function, toast?: (kind: string, message: string) => void,
 *   getMetadata: () => Object|null,       // live chat_metadata of the current chat
 *   getChat: () => Array,                 // live chat array
 *   getChatKey?: () => string,            // tells one chat from another
 *   getEntries: () => Array,              // stored summary entries of the chat
 *   getRequestTokenBudget?: () => number|undefined,
 *   getAnalysisProfile?: () => string,
 *   writeMetadata: (operation: {namespaces: string|string[], apply: Function}) => Promise,
 *   countRequestTokens: Function,         // the analysis runner's hooks
 *   requestAnalysis: Function,
 * }} input
 */
import { ANALYSIS_INTERVAL } from './memory/state-schema.mjs';
import * as MP from './memory/panel-logic.mjs';
import { createStateAnalysisRunner } from './memory/state-analysis.mjs';
import { buildStateFloors } from './memory/state-floors.mjs';
import * as Store from './memory/state-store.mjs';

// The gateway's billing steps, shown next to the two budgets they concern
// (`memory-retrieval.md` §2.3).
const BILLING_HINTS = Object.freeze({
    contextTokenBudget: '网关当前 80,000 token 输入会按 2× 计费。',
    requestTokenBudget: '后台请求的输入达到 80,000 token 可能按 2× 计费，达到 150,000 按 50×。',
});

export function createStatePanel(input) {
    const { h, clear } = input;
    const toast = typeof input.toast === 'function' ? input.toast : () => {};

    // The runner of the current chat, and what the last run that sent nothing
    // or stopped early reported.
    let runnerBox = null;
    let lastOutcome = null;
    // Whether the last run that analyzed something in this chat was admitted on
    // an approximate count: the analysis line then says so.
    let lastEstimated = false;
    // The progress floor whose mismatch was last reported in this chat: the
    // same mismatch is not toasted on every generation.
    let mismatchNotified = null;
    // Unsaved edits keep the inputs from being re-rendered, and tell the
    // analysis not to write back meanwhile. Unsaved summary settings do not:
    // they live only in the form and no analysis write-back reads them.
    let rosterDirty = false;
    let configDirty = false;
    let summaryDirty = false;
    // The rev each settings form was filled from. A save names it, so a change
    // made elsewhere in the meantime is reported instead of overwritten.
    let configBaseRev = null;
    let summaryBaseRev = null;
    // The chat the forms were last rendered for.
    let formOwnerKey = null;
    let formOwnerMetadata = undefined;
    // The inputs of the roster rows, in display order.
    let rosterRows = [];

    function field(labelText, control) {
        const row = h('label', 'ag-field');
        row.append(h('span', 'ag-field-label', labelText), control);
        return row;
    }

    const analysisLine = h('p', 'ag-note');
    const mismatchLine = h('p', 'ag-note ag-warn');
    const analyzeButton = h('button', 'menu_button ag-btn', '立即分析');
    analyzeButton.type = 'button';
    const analysisActions = h('div', 'ag-actions');
    analysisActions.append(analyzeButton);
    const rosterNote = h('p', 'ag-note');
    const rosterList = h('div', 'ag-list');
    const rosterError = h('p', 'ag-note ag-warn');
    const saveRosterButton = h('button', 'menu_button ag-btn', '保存名册');
    saveRosterButton.type = 'button';
    const enabledInput = document.createElement('input');
    enabledInput.type = 'checkbox';
    const intervalInput = document.createElement('input');
    intervalInput.type = 'text';
    intervalInput.inputMode = 'numeric';
    const configForm = h('div', 'ag-form');
    configForm.append(field('启用长期状态分析', enabledInput), field('每多少楼分析一次', intervalInput));
    const configError = h('p', 'ag-note ag-warn');
    const saveConfigButton = h('button', 'menu_button ag-btn', '保存设置');
    saveConfigButton.type = 'button';
    const rosterActions = h('div', 'ag-actions');
    rosterActions.append(saveRosterButton);
    const configActions = h('div', 'ag-actions');
    configActions.append(saveConfigButton);

    // Summary settings. The chat has no config until the user saves one; until
    // then the form shows the documented defaults with the default prompt.
    const summaryNote = h('p', 'ag-note');
    const summaryForm = h('div', 'ag-form');
    const summaryInputs = {};
    for (const definition of MP.CONFIG_FIELDS) {
        let control;
        if (definition.kind === 'boolean') {
            control = document.createElement('input');
            control.type = 'checkbox';
        } else if (definition.kind === 'text') {
            control = document.createElement('textarea');
            control.rows = 4;
        } else {
            control = document.createElement('input');
            control.type = 'text';
            control.inputMode = 'decimal';
        }
        control.id = `apercus_memory_${definition.key}`;
        control.addEventListener(definition.kind === 'boolean' ? 'change' : 'input', markSummaryDirty);
        summaryInputs[definition.key] = control;
        summaryForm.append(field(definition.label, control));
        if (Object.hasOwn(BILLING_HINTS, definition.key)) {
            summaryForm.append(h('p', 'ag-note', BILLING_HINTS[definition.key]));
        }
    }
    const summaryError = h('p', 'ag-note ag-warn');
    const saveSummaryButton = h('button', 'menu_button ag-btn', '保存摘要设置');
    saveSummaryButton.type = 'button';
    const summaryActions = h('div', 'ag-actions');
    summaryActions.append(saveSummaryButton);
    // Notes that only appear when there is something to say.
    mismatchLine.hidden = true;
    rosterError.hidden = true;
    configError.hidden = true;
    summaryError.hidden = true;

    const root = h('div', 'ag-state');
    root.append(
        h('h5', 'ag-section-title', '长期状态'),
        analysisLine,
        mismatchLine,
        analysisActions,
        h('h5', 'ag-section-title', '人物名册'),
        rosterNote,
        rosterList,
        rosterError,
        rosterActions,
        configForm,
        configError,
        configActions,
        h('h5', 'ag-section-title', '摘要设置'),
        summaryNote,
        summaryForm,
        summaryError,
        summaryActions,
    );

    function metadata() {
        return typeof input.getMetadata === 'function' ? input.getMetadata() : null;
    }

    function chatKey() {
        const key = typeof input.getChatKey === 'function' ? input.getChatKey() : '';
        return typeof key === 'string' ? key : '';
    }

    function contextOptions() {
        const budget = typeof input.getRequestTokenBudget === 'function' ? input.getRequestTokenBudget() : undefined;
        const profile = typeof input.getAnalysisProfile === 'function' ? input.getAnalysisProfile() : '';
        return {
            requestTokenBudget: budget,
            analysisProfile: typeof profile === 'string' ? profile : '',
        };
    }

    function readFloors() {
        const built = buildStateFloors({ chat: input.getChat(), entries: input.getEntries() });
        if (!built.ok) throw new Error(built.reason);
        return built.floors;
    }

    // One runner per chat: it keeps the single-flight flag and the failure
    // count, and what it computed for one chat is never written into another.
    function runnerFor(owner) {
        const key = chatKey();
        if (!runnerBox || runnerBox.key !== key || runnerBox.metadata !== owner) {
            runnerBox = { key, metadata: owner, runner: createRunner(key, owner) };
            lastOutcome = null;
            lastEstimated = false;
            mismatchNotified = null;
        }
        return runnerBox;
    }

    function createRunner(key, owner) {
        // Captured synchronously with getState, before any count/model await,
        // so a writeback cannot overwrite a namespace that moved on meanwhile.
        let expectedBase = null;
        return createStateAnalysisRunner({
            getFloors: async () => readFloors(),
            getState: async () => {
                if (metadata() !== owner) throw new Error('epoch_changed');
                const read = Store.readAnalysisContext(owner, contextOptions());
                if (!read.ok) throw new Error(read.reason);
                const snapshot = Store.snapshotExpectedBase(owner);
                if (!snapshot) throw new Error('metadata_invalid');
                expectedBase = snapshot;
                return read.context;
            },
            countRequestTokens: input.countRequestTokens,
            requestAnalysis: input.requestAnalysis,
            commitState: async ({ base, next }) => {
                if (chatKey() !== key || metadata() !== owner) {
                    return { ok: false, pause: false, kind: 'epoch_changed' };
                }
                const outcome = await writeMetadata(
                    [Store.MEMORY_KEY, Store.STATE_KEY],
                    (draft) => Store.commitAnalysis(draft, {
                        base,
                        next,
                        floors: readFloors(),
                        // The user has unsaved edits: nothing is written under them.
                        editing: rosterDirty || configDirty,
                        at: Date.now(),
                    }),
                    expectedBase ? { expectedBase } : {},
                );
                if (outcome.ok === true && outcome.applied === true) return { ok: true };
                if (outcome.discarded === true || outcome.reason === 'context_changed'
                    || outcome.localConflict === true) {
                    return { ok: false, pause: false, kind: 'epoch_changed' };
                }
                const inner = outcome.value && typeof outcome.value === 'object' ? outcome.value : null;
                if (inner && inner.ok === false) return inner;
                return { ok: false, kind: outcome.reason || 'metadata_write_failed' };
            },
            generateId: Store.createStateId,
        });
    }

    /**
     * Runs one analysis: automatic triggers pass `force: false`, the manual
     * button passes `true`. Automatic triggers run only while the analysis is
     * switched on and the runner is not paused by a failure; the manual button
     * reads whatever is left and resumes the automatic rhythm. Never throws
     * into the host.
     */
    async function runAnalysis(force) {
        try {
            const owner = metadata();
            const read = Store.readAnalysisContext(owner, contextOptions());
            if (!read.ok) {
                if (force) {
                    analysisLine.textContent = '长期状态数据无效，状态分析没运行。';
                    analysisLine.classList.add('ag-warn');
                    mismatchLine.hidden = true;
                }
                return;
            }
            // Nothing runs automatically while the user has it switched off.
            if (!force && read.context.config.enabled !== true) return;
            const box = runnerFor(owner);
            // A failed analysis pauses automatic triggers until the user retries.
            if (!force && box.runner.status().paused === true) return;
            const pending = box.runner.run(force ? { force: true } : undefined);
            // The manual run says it is under way and cannot start a second one.
            if (force) renderAnalysis();
            const result = await pending;
            // The run outlived its chat: the panel of another chat shows nothing of it.
            if (runnerBox !== box) return;
            if (result.ok !== true) {
                // `busy`: another run is already in flight; show its state.
                if (force) renderAnalysis();
                return;
            }
            const quiet = result.stop === null || result.stop === 'nothing_pending'
                || result.stop === 'paused';
            lastOutcome = quiet ? null : {
                stop: result.stop,
                kind: result.kind,
                progressMismatch: result.progressMismatch === true,
            };
            // The note stays through a run that has nothing due, and goes once
            // another count is what analyzed something.
            if (result.ran > 0) lastEstimated = result.estimated === true;
            if (result.progressMismatch === true) {
                // Said once per mismatched floor; the panel line keeps saying it.
                const position = read.context.progress === null ? null : read.context.progress.messageid;
                if (mismatchNotified !== position) {
                    mismatchNotified = position;
                    toast('warning', result.stop === null ? MP.STATE_MISMATCH_DONE_TEXT : MP.STATE_MISMATCH_TEXT);
                }
            }
            renderAnalysis();
        } catch {
            // The analysis must never break the SillyTavern pipeline.
        }
    }

    /**
     * Runs after SillyTavern ends a generation. Never throws into the host.
     */
    async function afterGeneration() {
        await runAnalysis(false);
    }

    function renderAnalysis() {
        const read = Store.readAnalysisState(metadata());
        if (!read.ok) {
            analysisLine.textContent = '存着的长期状态数据无效，状态分析没运行。';
            analysisLine.classList.add('ag-warn');
            mismatchLine.hidden = true;
            analyzeButton.disabled = false;
            return;
        }
        const status = runnerBox
            ? runnerBox.runner.status()
            : { running: false, consecutiveFailures: 0, paused: false };
        const view = MP.stateAnalysisView({
            status,
            progress: read.state.progress,
            lastKind: lastOutcome !== null && lastOutcome.stop === 'unavailable' ? lastOutcome.kind : null,
            lastFailure: lastOutcome !== null && lastOutcome.stop === 'failure'
                ? (lastOutcome.kind ?? 'unknown')
                : null,
            progressMismatch: lastOutcome !== null && lastOutcome.progressMismatch,
            estimated: lastEstimated,
        });
        analysisLine.textContent = view.text;
        analysisLine.classList.toggle('ag-warn', view.level === 'error' || view.level === 'unavailable');
        mismatchLine.textContent = view.mismatch;
        mismatchLine.hidden = view.mismatch === '';
        analyzeButton.disabled = status.running === true;
    }

    function markRosterDirty() {
        rosterDirty = true;
        rosterError.hidden = true;
    }

    function showRosterError(message) {
        rosterError.textContent = message;
        rosterError.hidden = false;
    }

    function renderRoster() {
        // Keep what the user is typing.
        if (rosterDirty) return;
        const read = Store.readRoster(metadata());
        const view = MP.rosterView(read.ok ? read.characters : undefined);
        clear(rosterList);
        rosterRows = [];
        view.rows.forEach((row, index) => {
            const name = document.createElement('input');
            name.type = 'text';
            name.value = row.name;
            name.setAttribute('aria-label', `第 ${index + 1} 个人物的正式名`);
            const aliases = document.createElement('input');
            aliases.type = 'text';
            aliases.value = row.aliases.join('、');
            aliases.placeholder = '多个用顿号分开';
            const always = document.createElement('input');
            always.type = 'checkbox';
            always.checked = row.alwaysInject;
            const item = h('div', 'ag-mem-item');
            item.append(field('正式名', name), field('别称', aliases), field('始终注入', always));
            rosterList.append(item);
            rosterRows.push({ id: row.id, name, aliases, always });
            name.addEventListener('input', markRosterDirty);
            aliases.addEventListener('input', markRosterDirty);
            always.addEventListener('change', markRosterDirty);
        });
        rosterNote.textContent = !read.ok
            ? '存着的名册数据无效，不能编辑。'
            : (view.total === 0
                ? '当前聊天还没有人物名册；人物由状态分析建立。'
                : `共 ${view.total} 个人物${view.invalid > 0 ? ` · 忽略 ${view.invalid} 条无效数据` : ''}。可以改正式名、增删别称、勾选「始终注入」。`);
        saveRosterButton.disabled = !read.ok || view.total === 0;
    }

    // Every metadata write goes through the one metadata route; this panel
    // never mutates the live chat_metadata before the route accepts the patch.
    async function writeMetadata(namespaces, apply, options = {}) {
        if (typeof input.writeMetadata !== 'function') {
            return { ok: false, applied: false, reason: 'writer_unavailable' };
        }
        try {
            const operation = { namespaces, apply };
            if (options && typeof options === 'object' && options.expectedBase !== undefined) {
                operation.expectedBase = options.expectedBase;
            }
            const outcome = await input.writeMetadata(operation);
            return outcome && typeof outcome === 'object'
                ? outcome
                : { ok: false, applied: false, reason: 'metadata_write_failed' };
        } catch {
            return { ok: false, applied: false, reason: 'metadata_write_failed' };
        }
    }

    async function saveRoster() {
        const owner = metadata();
        const read = Store.readRoster(owner);
        if (!read.ok) {
            showRosterError('存着的名册数据无效，未保存。');
            return;
        }
        const checked = MP.validateRosterDraft(rosterRows.map((row) => ({
            id: row.id,
            name: row.name.value,
            aliases: row.aliases.value,
            alwaysInject: row.always.checked,
        })), read.characters);
        if (!checked.ok) {
            showRosterError(MP.rosterErrorText(checked.errors));
            return;
        }
        const expectedBase = Store.snapshotExpectedBase(owner);
        if (!expectedBase) {
            showRosterError('名册没有保存上，请重试。');
            return;
        }
        const written = await writeMetadata(
            [Store.MEMORY_KEY],
            (draft) => Store.writeRoster(draft, checked.characters),
            { expectedBase },
        );
        if (!written.ok || written.applied !== true) {
            const inner = written.value && typeof written.value === 'object' ? written.value : null;
            showRosterError(inner && inner.ok === false
                ? '名册没有保存上，请重试。'
                : '名册没能写进聊天文件，请重试。');
            return;
        }
        rosterDirty = false;
        rosterError.hidden = true;
        renderAll();
        toast('success', '人物名册已保存。');
    }

    function markConfigDirty() {
        configDirty = true;
        configError.hidden = true;
    }

    function renderConfig() {
        const owner = metadata();
        const read = Store.readAnalysisState(owner);
        // Settings belong to a chat: there is nothing to edit without one.
        configForm.hidden = owner === null || !read.ok;
        saveConfigButton.disabled = configForm.hidden;
        if (configDirty || configForm.hidden) return;
        const config = read.state.config;
        enabledInput.checked = config.enabled === true;
        intervalInput.value = String(config.analysisInterval ?? MP.defaultStateConfigDraft().analysisInterval);
        configBaseRev = config.rev;
    }

    async function saveConfig() {
        const owner = metadata();
        const read = Store.readAnalysisState(owner);
        if (owner === null || !read.ok) {
            configError.textContent = '存着的设置数据无效，未保存。';
            configError.hidden = false;
            return;
        }
        const checked = MP.validateStateConfigDraft({
            enabled: enabledInput.checked,
            maxCommit: read.state.config.maxCommit,
            analysisInterval: intervalInput.value,
        });
        if (!checked.ok) {
            configError.textContent = checked.errors.some((error) => error.field === 'analysisInterval')
                ? `分析间隔要填 ${ANALYSIS_INTERVAL.min}–${ANALYSIS_INTERVAL.max} 的整数。`
                : '设置有误，未保存。';
            configError.hidden = false;
            return;
        }
        const written = await writeMetadata(
            [Store.STATE_KEY],
            (draft) => Store.writeStateConfig(draft, checked.config, configBaseRev),
        );
        if (!written.ok || written.applied !== true) {
            const inner = written.value && typeof written.value === 'object' ? written.value : null;
            const reason = inner && inner.ok === false ? inner.reason : written.reason;
            if (reason === 'rev_changed') {
                // Changed elsewhere since the form was filled: show what is
                // stored now and let the user make the edit again.
                configDirty = false;
                renderConfig();
            }
            configError.textContent = reason === 'rev_changed'
                ? '分析设置在别处被改过了，已重新载入最新的设置。你的修改没有保存，请再改一次。'
                : (inner && inner.ok === false
                    ? '设置没保存上，请重新填写后再试。'
                    : '设置没能写进聊天文件，请重试。');
            configError.hidden = false;
            return;
        }
        configBaseRev = written.value.config.rev;
        configDirty = false;
        configError.hidden = true;
        renderAll();
        toast('success', '分析设置已保存。');
    }

    function markSummaryDirty() {
        summaryDirty = true;
        summaryError.hidden = true;
    }

    function renderSummary() {
        const owner = metadata();
        const read = Store.readSummaryConfig(owner);
        // Settings belong to a chat: there is nothing to edit without one.
        summaryForm.hidden = owner === null || !read.ok;
        saveSummaryButton.disabled = summaryForm.hidden;
        summaryNote.textContent = owner === null
            ? ''
            : (!read.ok
                ? '存着的摘要设置无效，不能编辑。'
                : (read.config === null
                    ? '当前聊天还没有摘要设置。下面是默认值，改完点「保存摘要设置」才生效。'
                    : '摘要设置存在当前聊天里，只对当前聊天生效。'));
        if (summaryDirty || summaryForm.hidden) return;
        const draft = read.config === null
            ? { ...MP.defaultConfigDraft(), prompt: MP.DEFAULT_SUMMARY_PROMPT }
            : MP.configDraftOf(read.config);
        for (const definition of MP.CONFIG_FIELDS) {
            const control = summaryInputs[definition.key];
            if (definition.kind === 'boolean') control.checked = draft[definition.key] === true;
            else control.value = draft[definition.key];
        }
        // No config yet is "based on nothing", which the store takes as null.
        summaryBaseRev = read.config === null ? null : read.config.rev;
    }

    async function saveSummary() {
        const owner = metadata();
        const read = Store.readSummaryConfig(owner);
        if (owner === null || !read.ok) {
            summaryError.textContent = '存着的摘要设置无效，未保存。';
            summaryError.hidden = false;
            return;
        }
        const draft = {};
        for (const definition of MP.CONFIG_FIELDS) {
            const control = summaryInputs[definition.key];
            draft[definition.key] = definition.kind === 'boolean' ? control.checked : control.value;
        }
        const checked = MP.validateConfigDraft(draft);
        if (!checked.ok) {
            summaryError.textContent = MP.configErrorText(checked.errors);
            summaryError.hidden = false;
            return;
        }
        const written = await writeMetadata(
            [Store.MEMORY_KEY],
            (draft) => Store.writeSummaryConfig(draft, checked.config, summaryBaseRev),
        );
        if (!written.ok || written.applied !== true) {
            const inner = written.value && typeof written.value === 'object' ? written.value : null;
            const reason = inner && inner.ok === false ? inner.reason : written.reason;
            if (reason === 'rev_changed') {
                // Changed elsewhere since the form was filled: show what is
                // stored now and let the user make the edit again.
                summaryDirty = false;
                renderSummary();
            }
            summaryError.textContent = reason === 'rev_changed'
                ? '摘要设置在别处被改过了，已重新载入最新的设置。你的修改没有保存，请再改一次。'
                : (inner && inner.ok === false
                    ? '摘要设置没保存上，请重新填写后再试。'
                    : '摘要设置没能写进聊天文件，请重试。');
            summaryError.hidden = false;
            return;
        }
        summaryBaseRev = written.value.config.rev;
        summaryDirty = false;
        summaryError.hidden = true;
        renderAll();
        toast('success', '摘要设置已保存。');
    }

    // A switch to another chat (or to no chat) drops unsaved edits, whether or
    // not an analysis ever ran in the previous one.
    function syncChat() {
        const key = chatKey();
        const owner = metadata();
        if (formOwnerMetadata !== undefined && (formOwnerKey !== key || formOwnerMetadata !== owner)) {
            rosterDirty = false;
            configDirty = false;
            summaryDirty = false;
        }
        formOwnerKey = key;
        formOwnerMetadata = owner;
    }

    function renderAll() {
        syncChat();
        renderAnalysis();
        renderRoster();
        renderConfig();
        renderSummary();
    }

    /**
     * SillyTavern switched to or loaded a chat: a result built for the previous
     * chat state is discarded, and unsaved edits are dropped with it.
     */
    function chatChanged() {
        const owner = metadata();
        refresh();
        if (!owner || owner[Store.STATE_KEY] === undefined) return Promise.resolve();
        return writeMetadata([Store.STATE_KEY], (draft) => Store.bumpStateEpoch(draft)).then(() => {
            refresh();
        });
    }

    function refresh() {
        if (runnerBox && (runnerBox.key !== chatKey() || runnerBox.metadata !== metadata())) {
            runnerBox = null;
            lastOutcome = null;
            lastEstimated = false;
            mismatchNotified = null;
        }
        renderAll();
    }

    analyzeButton.addEventListener('click', () => { void runAnalysis(true); });
    saveRosterButton.addEventListener('click', () => { void saveRoster(); });
    saveConfigButton.addEventListener('click', () => { void saveConfig(); });
    saveSummaryButton.addEventListener('click', () => { void saveSummary(); });
    enabledInput.addEventListener('change', markConfigDirty);
    intervalInput.addEventListener('input', markConfigDirty);
    renderAll();

    return { root, refresh, chatChanged, afterGeneration };
}
