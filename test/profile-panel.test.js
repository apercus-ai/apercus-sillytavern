'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const dom = require('./helpers/dom-stub.js');

let Panel;

before(async () => {
    dom.install();
    Panel = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'profile-panel.mjs')).href);
});

function h(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
}

function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
}

function button(root, text) {
    return dom.findAll(root, (node) => node.tagName === 'BUTTON' && node.textContent === text)[0];
}

function textarea(root, id) {
    return dom.findAll(root, (node) => node.tagName === 'TEXTAREA' && node.id === id)[0];
}

test('manual save then learn preview and confirm writes only that profile', async () => {
    dom.install();
    const settings = {};
    let saves = 0;
    const toasts = [];
    const panel = Panel.createProfilePanel({
        h,
        clear,
        toast: (kind, message) => toasts.push({ kind, message }),
        getExtensionSettings: () => settings,
        saveSettings: async () => { saves += 1; return { ok: true }; },
        getRequestTokenBudget: () => 70000,
        currentModel: () => 'model-a',
        countRequestTokens: async () => ({
            status: 'ok', scope: 'request', accuracy: 'exact', total: 100,
        }),
        requestChat: async () => ({ ok: true, text: '整理后的摘要画像' }),
    });

    const summaryBox = textarea(panel.root, 'apercus_state_profile_summary');
    assert.ok(summaryBox);
    summaryBox.value = '请写得更短。';
    summaryBox.emit('input');
    button(panel.root, '保存画像').click();
    await dom.settle();

    assert.equal(saves, 1);
    assert.equal(settings.apercus_state_profile.summaryProfile.text, '请写得更短。');
    assert.equal(settings.apercus_state_profile.analysisProfile.text, '');
    const savedAt = settings.apercus_state_profile.summaryProfile.updatedAt;
    assert.ok(savedAt > 0);

    button(panel.root, '应用并学习').click();
    await dom.settle();
    const preview = dom.findAll(panel.root, (node) => node.tagName === 'TEXTAREA' && node.readOnly === true)[0];
    assert.equal(preview.value, '整理后的摘要画像');

    const applyButtons = dom.findAll(panel.root, (node) => node.tagName === 'BUTTON' && node.textContent === '确认应用');
    const summaryApply = applyButtons[0];
    summaryApply.click();
    await dom.settle();

    assert.equal(settings.apercus_state_profile.summaryProfile.text, '整理后的摘要画像');
    assert.ok(settings.apercus_state_profile.summaryProfile.updatedAt > savedAt);
    assert.equal(settings.apercus_state_profile.analysisProfile.text, '');
    assert.equal(saves, 2);
});

test('learn admission failure keeps the manually saved version and reports the reason', async () => {
    dom.install();
    const settings = {
        apercus_state_profile: {
            schema: 1,
            summaryProfile: { text: '旧', locked: false, updatedAt: 1 },
            analysisProfile: { text: '', locked: false, updatedAt: 0 },
        },
    };
    const panel = Panel.createProfilePanel({
        h,
        clear,
        getExtensionSettings: () => settings,
        saveSettings: async () => ({ ok: true }),
        getRequestTokenBudget: () => 1000,
        currentModel: () => 'model-a',
        countRequestTokens: async () => ({
            status: 'ok', scope: 'request', accuracy: 'exact', total: 900,
        }),
        requestChat: async () => ({ ok: true, text: '不应写入' }),
    });
    const summaryBox = textarea(panel.root, 'apercus_state_profile_summary');
    summaryBox.value = '新版本';
    summaryBox.emit('input');
    button(panel.root, '保存画像').click();
    await dom.settle();
    button(panel.root, '应用并学习').click();
    await dom.settle();
    assert.equal(settings.apercus_state_profile.summaryProfile.text, '新版本');
    const errors = dom.findAll(panel.root, (node) => node.className.includes('ag-warn') && !node.hidden);
    assert.ok(errors.some((node) => node.textContent.includes('预算')));
});

test('profile editor disables the textarea while save and learn are in flight', async () => {
    dom.install();
    const settings = {};
    let releaseSave;
    let releaseChat;
    const panel = Panel.createProfilePanel({
        h,
        clear,
        getExtensionSettings: () => settings,
        saveSettings: () => new Promise((resolve) => { releaseSave = resolve; }),
        getRequestTokenBudget: () => 70000,
        currentModel: () => 'model-a',
        countRequestTokens: async () => ({
            status: 'ok', scope: 'request', accuracy: 'exact', total: 100,
        }),
        requestChat: () => new Promise((resolve) => { releaseChat = resolve; }),
    });
    const summaryBox = textarea(panel.root, 'apercus_state_profile_summary');
    summaryBox.value = '第一版画像';
    summaryBox.emit('input');
    button(panel.root, '保存画像').click();
    await dom.settle();
    assert.ok(releaseSave, 'save is in flight');
    assert.equal(summaryBox.disabled, true, 'textarea is locked during save');
    releaseSave({ ok: true });
    await dom.settle();
    assert.equal(summaryBox.disabled, false);
    assert.equal(summaryBox.value, '第一版画像');

    button(panel.root, '应用并学习').click();
    await dom.settle();
    assert.ok(releaseChat, 'learn request is in flight');
    assert.equal(summaryBox.disabled, true, 'textarea is locked during learn');
    releaseChat({ ok: true, text: '整理后的画像' });
    await dom.settle();
    assert.equal(summaryBox.disabled, false);
    assert.equal(summaryBox.value, '第一版画像');
});
