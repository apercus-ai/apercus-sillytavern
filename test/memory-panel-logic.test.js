'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let P;

before(async () => {
    P = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'panel-logic.mjs')).href);
});

const validDraft = {
    enabled: true,
    prompt: '请把剧情压成事件摘要。',
    contextTokenBudget: '70000',
    requestTokenBudget: '65536',
    compressionTriggerRatio: '0.95',
    compressionTargetTokens: '45000',
    maxInjectMessages: '8',
    maxInjectTokens: '3000',
};

test('default draft matches documented defaults and fails only on the empty prompt', () => {
    const draft = P.defaultConfigDraft();
    assert.equal(draft.enabled, false);
    assert.equal(draft.contextTokenBudget, '70000');
    assert.equal(draft.requestTokenBudget, '65536');
    assert.equal(draft.compressionTriggerRatio, '0.95');
    assert.equal(draft.compressionTargetTokens, '45000');
    const result = P.validateConfigDraft(draft);
    assert.deepEqual(result.errors, [{ field: 'prompt', reason: 'prompt_invalid' }]);
    assert.equal(P.validateConfigDraft({ ...draft, prompt: '提示词' }).ok, true);
});

test('valid config draft normalizes to the exact documented fields', () => {
    const result = P.validateConfigDraft(validDraft);
    assert.equal(result.ok, true);
    assert.deepEqual(result.config, {
        enabled: true,
        prompt: '请把剧情压成事件摘要。',
        contextTokenBudget: 70000,
        requestTokenBudget: 65536,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 45000,
        maxInjectMessages: 8,
        maxInjectTokens: 3000,
    });
});

test('config draft rejects out-of-range, non-integer and missing values per field', () => {
    const result = P.validateConfigDraft({
        ...validDraft,
        contextTokenBudget: '1023',
        requestTokenBudget: 'abc',
        compressionTriggerRatio: '0',
        compressionTargetTokens: '262145',
        maxInjectMessages: '0',
        maxInjectTokens: '1.5',
        prompt: '   ',
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.errors.map((error) => error.field), [
        'contextTokenBudget',
        'requestTokenBudget',
        'compressionTargetTokens',
        'maxInjectMessages',
        'maxInjectTokens',
        'compressionTriggerRatio',
        'prompt',
    ]);
});

test('config draft rejects a ratio above one and unknown draft shapes', () => {
    assert.equal(P.validateConfigDraft({ ...validDraft, compressionTriggerRatio: '1.5' }).ok, false);
    assert.equal(P.validateConfigDraft(null).errors[0].reason, 'draft_invalid');
    assert.equal(P.validateConfigDraft([]).errors[0].reason, 'draft_invalid');
    assert.equal(P.validateConfigDraft({ ...validDraft, enabled: 'yes' }).ok, false);
});

test('entries view renders valid rows, labels statuses and counts invalid entries', () => {
    const view = P.entriesView({
        entries: [
            { id: 'e1', status: 'ok', rev: 2, s: '事件一', sources: [{ messageid: 1 }, { messageid: 2 }] },
            { id: 'e2', status: 'stale', rev: 3, s: '事件二', sources: [{ messageid: 3 }] },
            { id: 'e3', status: 'orphan', s: '事件三', sources: [] },
            { id: 'e4', status: 'weird' },
            { id: '', status: 'ok' },
            null,
        ],
    });
    assert.equal(view.total, 4);
    assert.equal(view.invalid, 2);
    assert.deepEqual(view.counts, { ok: 1, stale: 1, orphan: 1, unknown: 1 });
    assert.deepEqual(view.rows[0], {
        id: 'e1',
        status: 'ok',
        statusLabel: '有效',
        summary: '事件一',
        rev: 2,
        sourceCount: 2,
        canRetry: false,
        canDelete: true,
    });
    assert.equal(view.rows[1].canRetry, true);
    assert.equal(view.rows[3].statusLabel, '状态未知');
    assert.equal(view.rows[3].summary, '');
    assert.equal(view.rows[3].rev, null);
});

test('entries view of missing memory is empty, not an error', () => {
    for (const memory of [null, undefined, {}, { entries: 'x' }]) {
        const view = P.entriesView(memory);
        assert.equal(view.ok, true);
        assert.deepEqual(view.rows, []);
        assert.equal(view.total, 0);
    }
});

test('recall view labels every documented status without claiming injection', () => {
    assert.deepEqual(P.recallView(null), { status: 'none', label: '无召回', detail: '', consumed: false });
    assert.equal(P.recallView({ status: 'searching', consumed: false }).label, '检索中');
    const ready = P.recallView({ status: 'ready', consumed: false });
    assert.equal(ready.label, '已就绪');
    assert.ok(ready.detail.includes('下一次用户消息'));
    const consumed = P.recallView({ status: 'ready', consumed: true });
    assert.equal(consumed.consumed, true);
    assert.ok(consumed.detail.includes('已注入'));
    assert.equal(P.recallView({ status: 'empty' }).label, '无结果');
    assert.equal(P.recallView({ status: 'timeout' }).label, '检索超时');
    assert.equal(P.recallView({ status: 'bogus' }).status, 'unknown');
});

test('compression view prioritizes failure pause, then remaining batches, then last range', () => {
    assert.equal(P.compressionView({ failures: [{}, {}] }).level, 'paused');
    assert.equal(P.compressionView({ failures: [], remainingUnits: 3 }).level, 'running');
    assert.equal(P.compressionView({
        lastCompression: { batchId: 2, fromMessageid: 9, toMessageid: 12, endBoundaryHash: 'h' },
    }).text, '上次压缩：第 9–12 楼。');
    assert.equal(P.compressionView({
        lastCompression: { messageids: [12, 9, 10] },
    }).text, '尚无压缩记录。');
    assert.equal(P.compressionView({}).text, '尚无压缩记录。');
    assert.equal(P.compressionView({ lastCompression: { messageids: [] } }).text, '尚无压缩记录。');
});

test('token view grades the next request against the trigger', () => {
    const normal = P.tokenView({ current: 40000, next: 45000, trigger: 66500 });
    assert.equal(normal.level, 'normal');
    assert.equal(normal.text, '当前 40,000 · 下一条预计 45,000 · 触发 66,500');
    assert.equal(P.tokenView({ current: 40000, next: 60000, trigger: 66500 }).level, 'near');
    assert.equal(P.tokenView({ current: 40000, next: 66500, trigger: 66500 }).level, 'over');
    // Trigger = contextTokenBudget × ratio can be fractional.
    const fractional = P.tokenView({ current: 40000, next: 45000, trigger: 65536 * 0.95 });
    assert.equal(fractional.ok, true);
    assert.equal(fractional.text, '当前 40,000 · 下一条预计 45,000 · 触发 62,259');
    assert.deepEqual(P.tokenView({ current: -1, next: 1, trigger: 2 }), {
        ok: false,
        text: '计数不可用。',
    });
    assert.deepEqual(P.tokenView({ current: 1, next: 1, trigger: Number.NaN }), {
        ok: false,
        text: '计数不可用。',
    });
});

test('assistant diff view renders signed lines and truncates long values', () => {
    const view = P.assistantDiffView({
        ok: true,
        changes: [
            { path: 's', kind: 'changed', before: '旧', after: '新' },
            { path: 'tags[1]', kind: 'added', after: 'b' },
            { path: 'ext.mood', kind: 'removed', before: 'calm' },
            { path: 'long', kind: 'added', after: 'x'.repeat(200) },
        ],
    });
    assert.equal(view.ok, true);
    assert.equal(view.lines[0].sign, '~');
    assert.equal(view.lines[0].text, 's：\"旧\" → \"新\"');
    assert.equal(view.lines[1].sign, '+');
    assert.equal(view.lines[2].sign, '-');
    assert.ok(view.lines[3].text.endsWith('…'));
    assert.equal(P.assistantDiffView({ ok: true, changes: [] }).text, '没有变更。');
    assert.equal(P.assistantDiffView(null).ok, false);
    // Malformed change entries fail closed instead of throwing.
    assert.equal(P.assistantDiffView({ ok: true, changes: [null] }).ok, false);
    assert.equal(P.assistantDiffView({ ok: true, changes: [{ kind: 'added', after: 1 }] }).ok, false);
    // Unserializable values render a placeholder instead of throwing.
    const odd = P.assistantDiffView({
        ok: true,
        changes: [
            { path: 'big', kind: 'added', after: 1n },
            { path: 'fn', kind: 'removed', before: () => {} },
        ],
    });
    assert.equal(odd.ok, true);
    assert.match(odd.lines[0].text, /无法显示/);
    assert.match(odd.lines[1].text, /无法显示/);
});
