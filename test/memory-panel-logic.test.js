'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const path = require('node:path');

let P;

before(async () => {
    P = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'panel-logic.mjs')).href);
});

const validDraft = {
    enabled: true,
    prompt: '请把剧情压成事件摘要。',
    contextTokenBudget: '63000',
    requestTokenBudget: '70000',
    compressionTriggerRatio: '0.95',
    compressionTargetTokens: '40000',
    maxInjectMessages: '16',
    maxInjectTokens: '24000',
};

test('default draft matches documented defaults and fails only on the empty prompt', () => {
    const draft = P.defaultConfigDraft();
    assert.equal(draft.enabled, false);
    assert.equal(draft.contextTokenBudget, '63000');
    assert.equal(draft.requestTokenBudget, '70000');
    assert.equal(draft.compressionTriggerRatio, '0.95');
    assert.equal(draft.compressionTargetTokens, '40000');
    assert.equal(draft.maxInjectMessages, '16');
    assert.equal(draft.maxInjectTokens, '24000');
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
        contextTokenBudget: 63000,
        requestTokenBudget: 70000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000,
        maxInjectMessages: 16,
        maxInjectTokens: 24000,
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
        canUnhide: true,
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
    const normal = P.tokenView({ current: 40000, next: 45000, trigger: 59850 });
    assert.equal(normal.level, 'normal');
    assert.equal(normal.text, '当前 40,000 · 下一条预计 45,000 · 触发 59,850');
    assert.equal(P.tokenView({ current: 40000, next: 55000, trigger: 59850 }).level, 'near');
    assert.equal(P.tokenView({ current: 40000, next: 59850, trigger: 59850 }).level, 'over');
    // Trigger = contextTokenBudget × ratio can be fractional.
    const fractional = P.tokenView({ current: 40000, next: 45000, trigger: 63001 * 0.95 });
    assert.equal(fractional.ok, true);
    assert.equal(fractional.text, '当前 40,000 · 下一条预计 45,000 · 触发 59,851');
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

test('roster view lists valid characters and counts the broken ones', () => {
    const view = P.rosterView([
        { id: 'zhou00001', name: '周伯', aliases: ['周老头'], alwaysInject: true },
        { id: 'lin000001', name: '林远山', aliases: [] },
        { id: 'zhou00001', name: '重复 id', aliases: [] },
        { id: 'bad', name: '坏数据', aliases: [] },
        null,
    ]);
    assert.deepEqual(view, {
        ok: false,
        rows: [
            { id: 'zhou00001', name: '周伯', aliases: ['周老头'], alwaysInject: true },
            { id: 'lin000001', name: '林远山', aliases: [], alwaysInject: false },
        ],
        invalid: 3,
        total: 2,
    });
    assert.deepEqual(P.rosterView(undefined), { ok: true, rows: [], invalid: 0, total: 0 });
});

test('roster draft renames, edits aliases and toggles always-inject in place', () => {
    const original = [
        { id: 'zhou00001', name: '周伯', aliases: ['周老头'], alwaysInject: true },
        { id: 'lin000001', name: '林远山', aliases: [], alwaysInject: false },
    ];
    const edited = P.validateRosterDraft([
        { id: 'zhou00001', name: '周伯', aliases: ' 周老头、灰袍人 ', alwaysInject: false },
        { id: 'lin000001', name: '林叔', aliases: '', alwaysInject: true },
    ], original);
    assert.deepEqual(edited, {
        ok: true,
        characters: [
            { id: 'zhou00001', name: '周伯', aliases: ['周老头', '灰袍人'], alwaysInject: false },
            { id: 'lin000001', name: '林叔', aliases: [], alwaysInject: true },
        ],
    });
    // Rows cannot be added, removed, re-ordered or re-identified.
    for (const draft of [original.slice(0, 1), [original[1], original[0]], 'no']) {
        assert.equal(P.validateRosterDraft(draft, original).ok, false);
    }
    assert.equal(P.validateRosterDraft([{ ...original[0], id: 'other0001' }, original[1]], original).ok, false);
    assert.equal(P.validateRosterDraft(original, 'no').ok, false);

    assert.deepEqual(P.validateRosterDraft([
        original[0],
        { id: 'lin000001', name: '林远山', aliases: 7, alwaysInject: false },
    ], original), { ok: false, errors: [{ row: 1, field: 'aliases', reason: 'roster_alias_invalid' }] });
    // Two characters may not share a formal name.
    assert.deepEqual(P.validateRosterDraft([
        { id: 'zhou00001', name: '林叔', aliases: '周老头', alwaysInject: true },
        { id: 'lin000001', name: '林叔', aliases: '', alwaysInject: false },
    ], original), { ok: false, errors: [{ row: 1, field: 'name', reason: 'roster_name_conflict' }] });
    // An alias list may also arrive already split; an empty item is an error.
    assert.equal(P.validateRosterDraft([
        { id: 'zhou00001', name: '周伯', aliases: ['周老头', ' 灰袍人 '], alwaysInject: true },
        original[1],
    ], original).characters[0].aliases.join('|'), '周老头|灰袍人');
    assert.deepEqual(P.validateRosterDraft([{ ...original[0], aliases: '周老头、' }, original[1]], original), {
        ok: false, errors: [{ row: 0, field: 'aliases', reason: 'roster_alias_invalid' }],
    });
    // The panel edits stored aliases, which follow the formal-name cap (32).
    const longAlias = '灰袍人的正式名字真的很长';
    assert.equal(P.validateRosterDraft([
        { id: 'zhou00001', name: '周伯', aliases: `周老头、${longAlias}`, alwaysInject: true },
        original[1],
    ], original).ok, true);
    assert.deepEqual(P.validateRosterDraft([
        { id: 'zhou00001', name: '周伯', aliases: '名'.repeat(33), alwaysInject: true },
        original[1],
    ], original), { ok: false, errors: [{ row: 0, field: 'aliases', reason: 'roster_alias_invalid' }] });
});

test('state config draft validates the interval and the commit cap through the shared validator', () => {
    assert.deepEqual(P.defaultStateConfigDraft(), { enabled: true, maxCommit: '12', analysisInterval: '20' });
    assert.deepEqual(P.validateStateConfigDraft({ enabled: false, maxCommit: '5', analysisInterval: '30' }), {
        ok: true, config: { enabled: false, maxCommit: 5, analysisInterval: 30 },
    });
    assert.deepEqual(P.validateStateConfigDraft({ enabled: 'true', maxCommit: 12, analysisInterval: 1 }), {
        ok: true, config: { enabled: true, maxCommit: 12, analysisInterval: 1 },
    });
    assert.deepEqual(P.validateStateConfigDraft({ enabled: 'true', maxCommit: '13', analysisInterval: '31' }), {
        ok: false,
        errors: [
            { field: 'maxCommit', reason: 'maxCommit_invalid' },
            { field: 'analysisInterval', reason: 'analysisInterval_invalid' },
        ],
    });
    assert.equal(P.validateStateConfigDraft(null).ok, false);
    assert.equal(P.validateStateConfigDraft({ enabled: 1, maxCommit: '1.5', analysisInterval: '-1' }).ok, false);
});

test('state analysis view shows the last failure at once and says to retry manually', () => {
    assert.deepEqual(P.stateAnalysisView(null), { level: 'idle', text: '尚未分析。', mismatch: '' });
    assert.deepEqual(P.stateAnalysisView({ progress: { messageid: 39, hash: '0123456789abcdef' } }), {
        level: 'idle', text: '已分析到第 39 楼。', mismatch: '',
    });
    assert.deepEqual(P.stateAnalysisView({ progress: { messageid: 'x' } }), {
        level: 'idle', text: '尚未分析。', mismatch: '',
    });
    assert.equal(P.STATE_FAILURE_TEXT.request_failed,
        '状态分析请求没成功（网络错误或网关暂时不可用），这次没有写回。点「立即分析」重试。');
    assert.equal(P.STATE_FAILURE_TEXT.invalid_output,
        '模型这次的分析输出不合格，重发一次仍不合格，没有写回。点「立即分析」重试。');

    // A failed run shows its reason right away, not after three failures.
    assert.deepEqual(P.stateAnalysisView({
        lastFailure: 'request_failed', progress: null,
    }), {
        level: 'error',
        text: '状态分析请求没成功（网络错误或网关暂时不可用），这次没有写回。点「立即分析」重试。尚未分析。',
        mismatch: '',
    });
    assert.deepEqual(P.stateAnalysisView({
        lastFailure: 'invalid_output', progress: { messageid: 39 },
    }), {
        level: 'error',
        text: '模型这次的分析输出不合格，重发一次仍不合格，没有写回。点「立即分析」重试。已分析到第 39 楼。',
        mismatch: '',
    });
    // Another failure kind falls back to a generic line; unknown names are safe.
    for (const kind of ['storage_failed', 'apply_failed', 'constructor', 'toString']) {
        assert.deepEqual(P.stateAnalysisView({ lastFailure: kind, progress: null }), {
            level: 'error', text: '状态分析没成功，没有写回。点「立即分析」重试。尚未分析。', mismatch: '',
        }, kind);
    }
    assert.equal(P.stateAnalysisView({ lastFailure: '' }).level, 'idle');
    assert.equal(P.stateAnalysisView({ lastFailure: 7 }).level, 'idle');

    // Repeated failures put the count in front of the same reason.
    assert.equal(P.stateAnalysisView({
        status: { consecutiveFailures: 1 }, lastFailure: 'request_failed',
    }).text, '状态分析请求没成功（网络错误或网关暂时不可用），这次没有写回。点「立即分析」重试。尚未分析。');
    assert.equal(P.stateAnalysisView({
        status: { consecutiveFailures: 2 }, lastFailure: 'request_failed',
    }).text, '已连续失败 2 次。状态分析请求没成功（网络错误或网关暂时不可用），这次没有写回。点「立即分析」重试。尚未分析。');
    assert.equal(P.stateAnalysisView({
        status: { consecutiveFailures: 4 }, lastFailure: 'invalid_output',
    }).text, '已连续失败 4 次。模型这次的分析输出不合格，重发一次仍不合格，没有写回。点「立即分析」重试。尚未分析。');

    // Without a known failure kind, the count threshold still says something.
    const failing = (consecutiveFailures) => P.stateAnalysisView({
        status: { running: false, consecutiveFailures },
        progress: null,
    });
    assert.equal(failing(0).level, 'idle');
    assert.equal(failing(2).level, 'idle');
    assert.deepEqual(failing(3), {
        level: 'error', text: '状态分析已连续失败 3 次。点「立即分析」重试。尚未分析。', mismatch: '',
    });
    assert.deepEqual(P.stateAnalysisView({ status: { running: true, consecutiveFailures: 3 } }), {
        level: 'running', text: '状态分析进行中。', mismatch: '',
    });
});

test('state analysis view says plainly when a run sent nothing, and does not call it a failure', () => {
    // No whole-request count: the prerequisite is missing, so nothing ran.
    assert.deepEqual(P.stateAnalysisView({
        lastKind: 'count_unavailable', progress: { messageid: 39 },
    }), { level: 'unavailable', text: '拿不到完整请求的计数，状态分析没运行。已分析到第 39 楼。', mismatch: '' });
    assert.deepEqual(P.stateAnalysisView({ lastKind: 'over_budget', progress: null }), {
        level: 'unavailable',
        text: '要分析的内容超过了一次请求的预算，状态分析没运行。可以试试把分析间隔调小。尚未分析。',
        mismatch: '',
    });
    assert.deepEqual(P.stateAnalysisView({ lastKind: 'request_too_large', progress: { messageid: 39 } }), {
        level: 'unavailable',
        text: '这一段的内容超过了记忆后台请求的上限，状态分析没运行。可以试试把分析间隔调小。已分析到第 39 楼。',
        mismatch: '',
    });
    // Kinds that are failures or unknown do not use those lines.
    assert.equal(P.stateAnalysisView({ lastKind: 'request_failed' }).level, 'idle');
    assert.equal(P.stateAnalysisView({ lastKind: 'constructor' }).level, 'idle');
    assert.equal(P.stateAnalysisView({ lastKind: null }).text, '尚未分析。');
    // An unmet prerequisite is said before a failure from an earlier run.
    assert.deepEqual(P.stateAnalysisView({
        lastKind: 'count_unavailable', lastFailure: 'request_failed', progress: { messageid: 39 },
    }), { level: 'unavailable', text: '拿不到完整请求的计数，状态分析没运行。已分析到第 39 楼。', mismatch: '' });
    // A run admitted on an approximate count is said to be, next to where it got.
    assert.equal(P.stateAnalysisView({
        estimated: true, progress: { messageid: 39 },
    }).text, '已分析到第 39 楼。按估算计数。');
    assert.equal(P.stateAnalysisView({ estimated: false, progress: { messageid: 39 } }).text, '已分析到第 39 楼。');
    assert.equal(P.stateAnalysisView({ estimated: 'true', progress: { messageid: 39 } }).text, '已分析到第 39 楼。');
    // Nothing is known about a run that is still going.
    assert.equal(P.stateAnalysisView({ estimated: true, status: { running: true } }).text, '状态分析进行中。');
});

test('state analysis view keeps the progress mismatch on its own line next to any status', () => {
    const mismatch = P.stateAnalysisView({
        progressMismatch: true, progress: { messageid: 38 },
    });
    assert.equal(mismatch.level, 'idle');
    assert.equal(mismatch.text, '已分析到第 38 楼。');
    // Reported only: the panel must not claim it already re-read.
    assert.equal(mismatch.mismatch, P.STATE_MISMATCH_TEXT);
    assert.match(mismatch.mismatch, /下次会从那一楼重新读。$/);
    assert.doesNotMatch(mismatch.mismatch, /已从那一楼/);
    // Said once per mismatched floor; the toast differs by whether the re-read then ran.
    assert.equal(P.STATE_MISMATCH_DONE_TEXT, '上次分析到的楼层和记录对不上（可能删过楼、编辑过或切换过回复），已从那一楼重新分析。');
    assert.equal(P.stateAnalysisView({ progressMismatch: true, lastKind: 'count_unavailable' }).mismatch, P.STATE_MISMATCH_TEXT);
    assert.equal(P.stateAnalysisView({ progressMismatch: true, lastFailure: 'request_failed' }).mismatch, P.STATE_MISMATCH_TEXT);
    assert.equal(P.stateAnalysisView({ progressMismatch: true, status: { running: true } }).mismatch, '');
});

test('roster error text names the rows to fix in plain words', () => {
    assert.equal(P.rosterErrorText([]), '名册没有改动，未保存。');
    assert.equal(P.rosterErrorText([{ row: 1, field: 'aliases', reason: 'roster_alias_invalid' }]),
        '第 2 行：别称每条 1–32 字，多个用顿号分开，不能留空，未保存。');
    assert.equal(P.rosterErrorText([
        { row: 0, field: 'name', reason: 'roster_name_invalid' },
        { row: 1, field: 'name', reason: 'roster_name_conflict' },
    ]), '第 1 行：正式名只能填 1–32 字的一个名字；第 2 行：正式名或别称和别的人物重复了，未保存。');
    // Rows the panel cannot match to a character, unknown reasons, junk input.
    assert.equal(P.rosterErrorText([{ row: null, field: null, reason: 'draft_invalid' }]),
        '名册和存着的人物对不上，未保存。');
    assert.equal(P.rosterErrorText([{ row: 0, field: 'id', reason: 'something_new' }]), '第 1 行：内容无效，未保存。');
    assert.equal(P.rosterErrorText(null), '名册没有改动，未保存。');
});

test('the default summary prompt is the documented one, and it turns the defaults into a valid config', () => {
    // 与设计稿逐字一致：稿子改了，这里要先红。
    const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'memory-retrieval.md'), 'utf8').split(/\r?\n/);
    const heading = doc.findIndex((line) => line.startsWith('#### 默认摘要提示词'));
    assert.ok(heading >= 0, '设计稿里找不到「默认摘要提示词」一节');
    const open = doc.indexOf('```text', heading);
    let close = open + 1;
    while (close < doc.length && doc[close] !== '```') close += 1;
    const body = doc.slice(open + 1, close);
    while (body.length && body[body.length - 1] === '') body.pop();
    assert.equal(P.DEFAULT_SUMMARY_PROMPT, body.join('\n'));

    // 默认值加默认提示词直接就能保存；摘要开关仍是关的。
    assert.ok(P.DEFAULT_SUMMARY_PROMPT.length <= P.CONFIG_LIMITS.promptMaxLength);
    const result = P.validateConfigDraft({ ...P.defaultConfigDraft(), prompt: P.DEFAULT_SUMMARY_PROMPT });
    assert.equal(result.ok, true);
    assert.equal(result.config.enabled, false);
    assert.equal(result.config.prompt, P.DEFAULT_SUMMARY_PROMPT);
});

test('form values of a stored config round-trip through validation unchanged', () => {
    const stored = P.validateConfigDraft(validDraft).config;
    assert.deepEqual(P.configDraftOf(stored), validDraft);
    assert.deepEqual(P.validateConfigDraft(P.configDraftOf(stored)).config, stored);
});

test('each config validation reason becomes one sentence that names the setting', () => {
    const draft = { ...validDraft, enabled: 'yes', requestTokenBudget: '9', compressionTriggerRatio: '0', prompt: '' };
    const text = P.configErrorText(P.validateConfigDraft(draft).errors);
    assert.equal(text, [
        '「启用摘要」只能是开或关',
        '后台请求预算要填 1024–262144 的整数',
        '触发比例要填大于 0、不超过 1 的数',
        '摘要提示词不能为空，也不能超过 12000 字',
    ].join('；') + '，未保存。');
    // Every reason the validator can give has words of its own (not the generic fallback).
    for (const reason of ['draft_invalid', 'contextTokenBudget_invalid', 'compressionTargetTokens_invalid',
        'maxInjectMessages_invalid', 'maxInjectTokens_invalid']) {
        const text = P.configErrorText([{ field: null, reason }]);
        assert.equal(text.endsWith('，未保存。'), true, reason);
        assert.notEqual(text, '内容无效，未保存。', reason);
    }
    assert.equal(P.configErrorText([]), '设置没有改动，未保存。');
    assert.equal(P.configErrorText(null), '设置没有改动，未保存。');
    assert.equal(P.configErrorText([{ field: 'x', reason: 'never_seen' }]), '内容无效，未保存。');
});
