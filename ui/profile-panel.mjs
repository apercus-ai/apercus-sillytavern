/**
 * Summary and analysis profile editors (`long-term-state.md` §6).
 *
 * Thin DOM glue over `memory/profile.mjs`: manual save, explicit “应用并学习”
 * (preview diff, confirm, updatedAt conflict check) and persistence through
 * SillyTavern settings (`extension_settings.apercus_state_profile`). Nothing
 * here calls a model directly or writes browser storage.
 */

import {
    PROFILE_TEXT_MAX,
    readProfile,
    runProfileLearn,
    writeProfile,
} from './memory/profile.mjs';

const SCOPES = Object.freeze([
    { scope: 'summary', title: '摘要画像', hint: '只注入摘要生成请求；不写入剧情请求或状态分析。' },
    { scope: 'analysis', title: '分析画像', hint: '只注入长期状态分析请求；不写入剧情请求或摘要生成。' },
]);

const LEARN_FAILURE_TEXT = Object.freeze({
    count_unavailable: '计数不可用，画像没有学习。可以稍后重试「应用并学习」。',
    over_budget: '画像学习请求超出请求预算，没有发送。可以调高请求预算或缩短画像后重试。',
    request_failed: '画像学习请求失败，已保留你手动保存的版本，可以稍后重试。',
    response_invalid: '画像学习返回了无法使用的内容，已保留你手动保存的版本。',
    invalid_output: '画像学习输出不合格（为空、超长或带代码围栏），已保留你手动保存的版本。',
});

function failureText(kind) {
    return LEARN_FAILURE_TEXT[kind] || '画像学习没有完成，已保留你手动保存的版本，可以稍后重试。';
}

export function createProfilePanel(input) {
    const { h, clear } = input;
    const toast = typeof input.toast === 'function' ? input.toast : () => {};
    const saveSettings = typeof input.saveSettings === 'function'
        ? input.saveSettings
        : async () => ({ ok: false, uncertain: false, reason: 'save_unavailable' });

    const root = h('div', 'ag-profiles');

    const editors = SCOPES.map((definition) => {
        const title = h('h5', 'ag-section-title', definition.title);
        const hint = h('p', 'ag-note', definition.hint);
        const textarea = document.createElement('textarea');
        textarea.rows = 5;
        textarea.className = 'text_pole ag-profile-text';
        textarea.id = `apercus_state_profile_${definition.scope}`;
        textarea.setAttribute('aria-label', definition.title);
        textarea.maxLength = PROFILE_TEXT_MAX;
        const note = h('p', 'ag-note');
        const error = h('p', 'ag-note ag-warn');
        error.hidden = true;
        const saveButton = h('button', 'menu_button ag-btn', '保存画像');
        saveButton.type = 'button';
        const learnButton = h('button', 'menu_button ag-btn', '应用并学习');
        learnButton.type = 'button';
        const confirmRow = h('div', 'ag-actions');
        confirmRow.hidden = true;
        const confirmNote = h('p', 'ag-note');
        const newPreview = document.createElement('textarea');
        newPreview.rows = 5;
        newPreview.className = 'text_pole ag-profile-text';
        newPreview.readOnly = true;
        const applyButton = h('button', 'menu_button ag-btn', '确认应用');
        applyButton.type = 'button';
        const cancelButton = h('button', 'menu_button ag-btn', '取消');
        cancelButton.type = 'button';
        confirmRow.append(newPreview, applyButton, cancelButton);

        const actions = h('div', 'ag-actions');
        actions.append(saveButton, learnButton);
        root.append(title, hint, textarea, note, actions, error, confirmNote, confirmRow);

        return {
            definition,
            textarea,
            note,
            error,
            saveButton,
            learnButton,
            confirmRow,
            confirmNote,
            newPreview,
            applyButton,
            cancelButton,
            dirty: false,
            baseUpdatedAt: 0,
            storedText: '',
            // Last manual save pair for “应用并学习”: old text -> saved new text.
            learnBefore: null,
            learnAfter: null,
            preview: null,
            pending: false,
        };
    });

    function extensionSettings() {
        return typeof input.getExtensionSettings === 'function' ? input.getExtensionSettings() : null;
    }

    function showError(editor, text) {
        editor.error.textContent = text;
        editor.error.hidden = !text;
    }

    function renderEditor(editor) {
        const read = readProfile(extensionSettings(), editor.definition.scope);
        if (!read.ok) {
            editor.note.textContent = '存着的画像设置无效，不能编辑。';
            editor.textarea.disabled = true;
            editor.saveButton.disabled = true;
            editor.learnButton.disabled = true;
            editor.preview = null;
            editor.confirmRow.hidden = true;
            return;
        }
        // 保存 / 应用并学习在途期间禁编辑，避免完成时把新输入覆盖掉。
        editor.textarea.disabled = editor.pending;
        editor.baseUpdatedAt = read.profile.updatedAt;
        editor.storedText = read.profile.text;
        if (!editor.dirty) editor.textarea.value = read.profile.text;
        editor.note.textContent = read.profile.text.length === 0
            ? '还没有内容。写好后点「保存画像」；修改后想按你的改法整理，再点「应用并学习」。'
            : '直接编辑内容后点「保存画像」；保存后可点「应用并学习」让模型按你的改法整理。';
        editor.saveButton.disabled = editor.pending;
        editor.learnButton.disabled = editor.pending || editor.learnBefore === null && editor.storedText.length === 0;
        editor.confirmRow.hidden = editor.preview === null;
        if (editor.preview !== null) {
            editor.confirmNote.textContent = '下面是根据你的修改整理出的新画像，确认后才会写入；取消则保留你手动保存的版本。';
            editor.newPreview.value = editor.preview.text;
        } else {
            editor.confirmNote.textContent = '';
        }
        editor.applyButton.disabled = editor.pending;
        editor.cancelButton.disabled = editor.pending;
    }

    function renderAll() {
        for (const editor of editors) renderEditor(editor);
    }

    function persistProfileSettings(nextSettings) {
        const settings = extensionSettings();
        if (!settings || typeof settings !== 'object') {
            return Promise.resolve({ ok: false, uncertain: false, reason: 'settings_unavailable' });
        }
        const previous = settings.apercus_state_profile;
        settings.apercus_state_profile = nextSettings;
        return Promise.resolve(saveSettings()).then((result) => {
            if (!result || result.ok !== true) {
                if (previous === undefined) delete settings.apercus_state_profile;
                else settings.apercus_state_profile = previous;
                return { ok: false, uncertain: Boolean(result && result.uncertain), reason: result?.reason || 'save_failed' };
            }
            return { ok: true, uncertain: result.uncertain === true };
        });
    }

    async function saveManual(editor) {
        if (editor.pending) return;
        showError(editor, '');
        const text = editor.textarea.value;
        if (text.length > PROFILE_TEXT_MAX) {
            showError(editor, `画像不能超过 ${PROFILE_TEXT_MAX} 字。`);
            return;
        }
        const read = readProfile(extensionSettings(), editor.definition.scope);
        if (!read.ok) {
            showError(editor, '存着的画像设置无效，未保存。');
            return;
        }
        const written = writeProfile(extensionSettings(), editor.definition.scope, {
            text,
            expectedUpdatedAt: read.profile.updatedAt,
        });
        if (!written.ok) {
            showError(editor, written.reason === 'conflict'
                ? '画像在别处被改过了，已重新载入最新内容。你的修改没有保存，请再改一次。'
                : '画像没有保存上，请稍后重试。');
            if (written.reason === 'conflict') {
                editor.dirty = false;
                renderEditor(editor);
            }
            return;
        }
        editor.pending = true;
        renderEditor(editor);
        const saved = await persistProfileSettings(written.settings);
        editor.pending = false;
        if (!saved.ok) {
            showError(editor, saved.uncertain
                ? '画像保存到了内存但未能确认写入酒馆设置，请检查后重试。'
                : '画像没能写入酒馆设置，请重试。');
            renderEditor(editor);
            return;
        }
        editor.dirty = false;
        editor.baseUpdatedAt = written.profile.updatedAt;
        editor.storedText = written.profile.text;
        if (read.profile.text !== text || editor.learnBefore === null) {
            editor.learnBefore = read.profile.text;
            editor.learnAfter = text;
        }
        editor.preview = null;
        renderEditor(editor);
        toast('success', '画像已保存。');
    }

    async function startLearn(editor) {
        if (editor.pending) return;
        showError(editor, '');
        if (editor.textarea.value !== editor.storedText) {
            showError(editor, '画像有尚未保存的修改，请先点「保存画像」，再点「应用并学习」。');
            return;
        }
        const after = editor.learnAfter ?? editor.storedText;
        const before = editor.learnBefore ?? editor.storedText;
        if (after.trim().length === 0) {
            showError(editor, '画像为空，没什么可以学习的；请先写内容并保存。');
            return;
        }
        const model = typeof input.currentModel === 'function' ? input.currentModel() : null;
        const budget = typeof input.getRequestTokenBudget === 'function'
            ? input.getRequestTokenBudget()
            : undefined;
        editor.pending = true;
        editor.learnButton.textContent = '正在学习…';
        renderEditor(editor);
        const result = await runProfileLearn({
            scope: editor.definition.scope,
            before,
            after,
            model: model || '',
            requestTokenBudget: budget,
            countRequestTokens: input.countRequestTokens,
            requestChat: input.requestChat,
        });
        editor.pending = false;
        editor.learnButton.textContent = '应用并学习';
        if (!result.ok) {
            renderEditor(editor);
            showError(editor, failureText(result.kind));
            return;
        }
        editor.preview = { text: result.text };
        renderEditor(editor);
    }

    async function confirmLearn(editor) {
        if (editor.pending || editor.preview === null) return;
        showError(editor, '');
        const read = readProfile(extensionSettings(), editor.definition.scope);
        if (!read.ok) {
            editor.preview = null;
            renderEditor(editor);
            showError(editor, '存着的画像设置无效，未应用。');
            return;
        }
        if (read.profile.updatedAt !== editor.baseUpdatedAt) {
            editor.preview = null;
            renderEditor(editor);
            showError(editor, '画像在你确认前被改过了，已重新载入最新内容；请重新点「应用并学习」。');
            return;
        }
        const written = writeProfile(extensionSettings(), editor.definition.scope, {
            text: editor.preview.text,
            expectedUpdatedAt: editor.baseUpdatedAt,
        });
        if (!written.ok) {
            editor.preview = null;
            renderEditor(editor);
            showError(editor, '画像没有写入，请重试。');
            return;
        }
        editor.pending = true;
        renderEditor(editor);
        const saved = await persistProfileSettings(written.settings);
        editor.pending = false;
        if (!saved.ok) {
            showError(editor, '画像没能写入酒馆设置，请重试。');
            renderEditor(editor);
            return;
        }
        editor.dirty = false;
        editor.baseUpdatedAt = written.profile.updatedAt;
        editor.storedText = written.profile.text;
        editor.textarea.value = written.profile.text;
        editor.learnBefore = read.profile.text;
        editor.learnAfter = written.profile.text;
        editor.preview = null;
        renderEditor(editor);
        toast('success', '画像已应用并学习。');
    }

    for (const editor of editors) {
        editor.textarea.addEventListener('input', () => {
            editor.dirty = true;
            showError(editor, '');
        });
        editor.saveButton.addEventListener('click', () => { void saveManual(editor); });
        editor.learnButton.addEventListener('click', () => { void startLearn(editor); });
        editor.applyButton.addEventListener('click', () => { void confirmLearn(editor); });
        editor.cancelButton.addEventListener('click', () => {
            if (editor.pending) return;
            editor.preview = null;
            renderEditor(editor);
        });
    }
    renderAll();

    return {
        root,
        refresh() {
            for (const editor of editors) {
                if (!editor.dirty && !editor.pending) renderEditor(editor);
            }
        },
    };
}
