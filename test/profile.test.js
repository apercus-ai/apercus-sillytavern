'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let P;

before(async () => {
    P = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'profile.mjs')).href);
});

const MODEL = 'deepseek-v4.1-flash';

const DEFAULT_SETTINGS = {
    schema: 1,
    summaryProfile: { text: '', locked: false, updatedAt: 0 },
    analysisProfile: { text: '', locked: false, updatedAt: 0 },
};

function validSettings(overrides = {}) {
    return {
        schema: 1,
        summaryProfile: { text: '摘要偏好', locked: false, updatedAt: 100 },
        analysisProfile: { text: '分析偏好', locked: true, updatedAt: 200 },
        ...overrides,
    };
}

function learnHarness(options = {}) {
    const calls = { count: [], chat: [] };
    const countImpl = options.count ?? (() => ({
        status: 'ok', accuracy: 'exact', scope: 'request', total: 1000,
    }));
    const chatImpl = options.chat ?? (() => ({ ok: true, text: '  新画像  ' }));
    const input = {
        scope: 'summary',
        before: '旧',
        after: '新',
        model: MODEL,
        requestTokenBudget: 70000,
        countRequestTokens: async (request) => {
            calls.count.push(request);
            return countImpl(request, calls.count.length);
        },
        requestChat: async (request, meta) => {
            calls.chat.push({ request, meta });
            return chatImpl(request, meta, calls.chat.length);
        },
        ...(options.input ?? {}),
    };
    return { input, calls };
}

test('default profile settings and text limit', () => {
    assert.equal(P.PROFILE_TEXT_MAX, 12000);
    const first = P.createDefaultProfileSettings();
    const second = P.createDefaultProfileSettings();
    assert.deepEqual(first, DEFAULT_SETTINGS);
    assert.notEqual(first, second);
    assert.notEqual(first.summaryProfile, second.summaryProfile);
    assert.deepEqual(P.validateProfileSettings(first), { ok: true });
});

test('validateProfileSettings is strict about keys, types and limits', () => {
    assert.deepEqual(P.validateProfileSettings(validSettings()), { ok: true });
    assert.deepEqual(P.validateProfileSettings({
        ...validSettings(),
        summaryProfile: { text: 'x'.repeat(12000), locked: false, updatedAt: 0 },
    }), { ok: true });

    const invalid = [
        null,
        [],
        'x',
        validSettings({ schema: 2 }),
        validSettings({ extra: true }),
        { schema: 1, summaryProfile: validSettings().summaryProfile },
        { schema: 1, analysisProfile: validSettings().analysisProfile },
        validSettings({ summaryProfile: { ...validSettings().summaryProfile, extra: 1 } }),
        validSettings({ summaryProfile: { ...validSettings().summaryProfile, text: 1 } }),
        validSettings({ summaryProfile: { ...validSettings().summaryProfile, text: 'x'.repeat(12001) } }),
        validSettings({ summaryProfile: { ...validSettings().summaryProfile, locked: 1 } }),
        validSettings({ summaryProfile: { ...validSettings().summaryProfile, updatedAt: -1 } }),
        validSettings({ summaryProfile: { ...validSettings().summaryProfile, updatedAt: 1.5 } }),
        validSettings({ summaryProfile: { text: 'x', locked: false } }),
        validSettings({ analysisProfile: { text: 'x', locked: false, updatedAt: 0, extra: 1 } }),
    ];
    for (const value of invalid) {
        const result = P.validateProfileSettings(value);
        assert.equal(result.ok, false, JSON.stringify(value));
        assert.equal(typeof result.reason, 'string');
    }
});

test('readProfile returns defaults before any save and validates stored data', () => {
    const defaultRead = P.readProfile(undefined, 'summary');
    assert.equal(defaultRead.ok, true);
    assert.deepEqual(defaultRead.profile, DEFAULT_SETTINGS.summaryProfile);
    assert.deepEqual(defaultRead.settings, DEFAULT_SETTINGS);

    const emptyRead = P.readProfile({}, 'analysis');
    assert.equal(emptyRead.ok, true);
    assert.deepEqual(emptyRead.profile, DEFAULT_SETTINGS.analysisProfile);
    assert.deepEqual(emptyRead.settings, DEFAULT_SETTINGS);

    const stored = validSettings();
    const snapshot = JSON.stringify(stored);
    const summary = P.readProfile({ apercus_state_profile: stored }, 'summary');
    assert.equal(summary.ok, true);
    assert.deepEqual(summary.profile, stored.summaryProfile);
    assert.deepEqual(summary.settings, stored);
    const analysis = P.readProfile({ apercus_state_profile: stored }, 'analysis');
    assert.deepEqual(analysis.profile, stored.analysisProfile);
    assert.equal(JSON.stringify(stored), snapshot);

    assert.equal(P.readProfile(undefined, 'other').reason, 'scope_invalid');
    assert.equal(P.readProfile(null, 'summary').reason, 'settings_invalid');
    assert.equal(P.readProfile([], 'summary').reason, 'settings_invalid');
    assert.equal(
        P.readProfile({ apercus_state_profile: validSettings({ schema: 2 }) }, 'summary').reason,
        'profile_schema_invalid',
    );
});

test('writeProfile updates only the chosen profile and never mutates input', () => {
    const created = P.writeProfile(undefined, 'summary', {
        text: '新摘要',
        expectedUpdatedAt: 0,
        now: 100,
    });
    assert.equal(created.ok, true);
    assert.deepEqual(created.settings, {
        schema: 1,
        summaryProfile: { text: '新摘要', locked: false, updatedAt: 100 },
        analysisProfile: { text: '', locked: false, updatedAt: 0 },
    });
    assert.deepEqual(created.profile, { text: '新摘要', locked: false, updatedAt: 100 });

    const stored = validSettings();
    const snapshot = JSON.stringify(stored);
    const extensionSettings = { apercus_state_profile: stored, other: true };
    const written = P.writeProfile(extensionSettings, 'summary', {
        text: '改过的摘要',
        expectedUpdatedAt: 100,
        now: 50,
    });
    assert.equal(written.ok, true);
    assert.equal(written.profile.updatedAt, 101);
    assert.equal(written.profile.locked, false);
    assert.deepEqual(written.settings.summaryProfile, {
        text: '改过的摘要',
        locked: false,
        updatedAt: 101,
    });
    assert.deepEqual(written.settings.analysisProfile, stored.analysisProfile);
    assert.equal(JSON.stringify(stored), snapshot);
    assert.equal(JSON.stringify(extensionSettings), JSON.stringify({ apercus_state_profile: stored, other: true }));
    assert.notEqual(written.settings, stored);
    assert.notEqual(written.settings.summaryProfile, stored.summaryProfile);

    const later = P.writeProfile(extensionSettings, 'analysis', {
        text: '改过的分析',
        expectedUpdatedAt: 200,
        now: 500,
    });
    assert.equal(later.ok, true);
    assert.equal(later.profile.updatedAt, 500);
    assert.equal(later.profile.locked, true);
    assert.deepEqual(later.settings.summaryProfile, stored.summaryProfile);
    assert.deepEqual(later.settings.analysisProfile, {
        text: '改过的分析',
        locked: true,
        updatedAt: 500,
    });

    const emptyObject = P.writeProfile({}, 'summary', {
        text: 'x',
        expectedUpdatedAt: 0,
        now: 0,
    });
    assert.equal(emptyObject.ok, true);
    assert.equal(emptyObject.profile.updatedAt, 1);
});

test('writeProfile enforces conflict, limits and valid inputs', () => {
    const stored = validSettings();
    assert.deepEqual(P.writeProfile({ apercus_state_profile: stored }, 'summary', {
        text: 'x',
        expectedUpdatedAt: 99,
        now: 300,
    }), { ok: false, reason: 'conflict' });
    assert.deepEqual(P.writeProfile({ apercus_state_profile: stored }, 'summary', {
        text: 'x',
        expectedUpdatedAt: undefined,
    }), { ok: false, reason: 'conflict' });
    assert.equal(P.writeProfile(undefined, 'summary', {
        text: 'x',
        expectedUpdatedAt: 1,
    }).reason, 'conflict');

    const ok = P.writeProfile({ apercus_state_profile: stored }, 'summary', {
        text: 'x'.repeat(12000),
        expectedUpdatedAt: 100,
        now: 100,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.profile.text.length, 12000);
    assert.equal(P.writeProfile({ apercus_state_profile: stored }, 'summary', {
        text: 'x'.repeat(12001),
        expectedUpdatedAt: 100,
    }).reason, 'profile_text_invalid');
    assert.equal(P.writeProfile({ apercus_state_profile: stored }, 'summary', {
        text: 1,
        expectedUpdatedAt: 100,
    }).reason, 'profile_text_invalid');

    assert.equal(P.writeProfile(stored, 'other', {
        text: 'x', expectedUpdatedAt: 100,
    }).reason, 'scope_invalid');
    assert.equal(P.writeProfile(stored, 'summary', null).reason, 'input_invalid');
    assert.equal(P.writeProfile(stored, 'summary', {
        text: 'x', expectedUpdatedAt: 100, now: -1,
    }).reason, 'now_invalid');
    assert.equal(P.writeProfile(stored, 'summary', {
        text: 'x', expectedUpdatedAt: 100, now: 1.5,
    }).reason, 'now_invalid');
    assert.equal(P.writeProfile(null, 'summary', {
        text: 'x', expectedUpdatedAt: 0,
    }).reason, 'settings_invalid');
    assert.equal(P.writeProfile({ apercus_state_profile: validSettings({ schema: 2 }) }, 'summary', {
        text: 'x', expectedUpdatedAt: 0,
    }).reason, 'profile_schema_invalid');
});

test('buildProfileLearnRequest sends only this profile, its texts and changed diff', () => {
    const input = { scope: 'summary', before: '旧偏好', after: '新偏好' };
    const snapshot = JSON.stringify(input);
    const built = P.buildProfileLearnRequest(input);
    assert.equal(built.ok, true);
    assert.equal(built.request.messages.length, 2);
    assert.equal(built.request.messages[0].role, 'system');
    assert.match(built.request.messages[0].content, /12000/);
    assert.match(built.request.messages[0].content, /代码围栏/);
    assert.match(built.request.messages[0].content, /只输出/);
    assert.deepEqual(JSON.parse(built.request.messages[1].content), {
        scope: 'summary',
        before: '旧偏好',
        after: '新偏好',
        diff: [{ path: 'text', kind: 'changed', before: '旧偏好', after: '新偏好' }],
    });
    assert.equal(JSON.stringify(input), snapshot);

    const unchanged = P.buildProfileLearnRequest({ scope: 'analysis', before: '同', after: '同' });
    assert.equal(unchanged.ok, true);
    assert.deepEqual(JSON.parse(unchanged.request.messages[1].content), {
        scope: 'analysis',
        before: '同',
        after: '同',
        diff: [],
    });

    assert.equal(P.buildProfileLearnRequest(null).reason, 'input_invalid');
    assert.equal(P.buildProfileLearnRequest({ scope: 'other', before: 'a', after: 'b' }).reason, 'scope_invalid');
    assert.equal(P.buildProfileLearnRequest({ scope: 'summary', before: 1, after: 'b' }).reason, 'before_invalid');
    assert.equal(P.buildProfileLearnRequest({ scope: 'summary', before: 'a', after: 1 }).reason, 'after_invalid');
});

test('parseProfileLearnOutput trims plain text and rejects invalid answers', () => {
    assert.deepEqual(P.parseProfileLearnOutput('  新画像\n '), { ok: true, text: '新画像' });
    assert.deepEqual(P.parseProfileLearnOutput('x'.repeat(12000)), { ok: true, text: 'x'.repeat(12000) });

    const invalid = [
        null,
        1,
        '',
        '   ',
        'x'.repeat(12001),
        '```\n新画像\n```',
        '```新画像```',
        '新画像```',
        '```\n新画像',
    ];
    for (const text of invalid) {
        assert.deepEqual(P.parseProfileLearnOutput(text), {
            ok: false,
            kind: 'invalid_output',
        }, JSON.stringify(text));
    }
});

test('runProfileLearn counts, admits, sends once and parses the answer', async () => {
    const { input, calls } = learnHarness();
    const result = await P.runProfileLearn(input);
    assert.deepEqual(result, { ok: true, text: '新画像' });
    assert.equal(calls.count.length, 1);
    assert.equal(calls.chat.length, 1);
    const counted = calls.count[0];
    assert.equal(counted.model, MODEL);
    assert.equal(counted.messages.length, 2);
    assert.deepEqual(calls.chat[0].request, counted);
    assert.deepEqual(calls.chat[0].meta, { task: 'profile' });
});

test('runProfileLearn admission accepts exact and upper-bound approx only', async () => {
    const upper = learnHarness({
        count: () => ({ status: 'ok', accuracy: 'approx', bound: 'upper', scope: 'request', total: 1000 }),
    });
    assert.equal((await P.runProfileLearn(upper.input)).ok, true);

    const badCounts = [
        { status: 'unavailable', reason: 'count_failed' },
        { status: 'ok', accuracy: 'exact', scope: 'text', total: 1000 },
        { status: 'ok', accuracy: 'rough', scope: 'request', total: 1000 },
        { status: 'ok', accuracy: 'approx', scope: 'request', total: 1000 },
        { status: 'ok', accuracy: 'approx', bound: 'lower', scope: 'request', total: 1000 },
        { status: 'ok', accuracy: 'exact', scope: 'request', total: -1 },
        null,
    ];
    for (const count of badCounts) {
        const run = learnHarness({ count: () => count });
        assert.deepEqual(await P.runProfileLearn(run.input), {
            ok: false,
            kind: 'count_unavailable',
        }, JSON.stringify(count));
        assert.equal(run.calls.count.length, 1);
        assert.equal(run.calls.chat.length, 0);
    }

    const throwing = learnHarness({ count: () => { throw new Error('boom'); } });
    assert.deepEqual(await P.runProfileLearn(throwing.input), {
        ok: false,
        kind: 'count_unavailable',
    });
    assert.equal(throwing.calls.chat.length, 0);
});

test('runProfileLearn enforces the 16384 output reserve against the budget', async () => {
    const over = learnHarness({
        count: () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 53617 }),
    });
    assert.deepEqual(await P.runProfileLearn(over.input), {
        ok: false,
        kind: 'over_budget',
    });
    assert.equal(over.calls.chat.length, 0);

    const boundary = learnHarness({
        count: () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 53616 }),
    });
    assert.equal((await P.runProfileLearn(boundary.input)).ok, true);

    const customReserve = learnHarness({
        count: () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 69901 }),
        input: { outputReserve: 100 },
    });
    assert.equal((await P.runProfileLearn(customReserve.input)).kind, 'over_budget');

    const customBoundary = learnHarness({
        count: () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 69900 }),
        input: { outputReserve: 100 },
    });
    assert.equal((await P.runProfileLearn(customBoundary.input)).ok, true);
});

test('runProfileLearn does not retry failures or invalid output', async () => {
    const failed = learnHarness({ chat: () => ({ ok: false, kind: 'request_failed' }) });
    assert.deepEqual(await P.runProfileLearn(failed.input), {
        ok: false,
        kind: 'request_failed',
    });
    assert.equal(failed.calls.chat.length, 1);

    const responseInvalid = learnHarness({ chat: () => ({ ok: false, kind: 'response_invalid' }) });
    assert.deepEqual(await P.runProfileLearn(responseInvalid.input), {
        ok: false,
        kind: 'response_invalid',
    });
    assert.equal(responseInvalid.calls.chat.length, 1);

    const throwing = learnHarness({ chat: () => { throw new Error('boom'); } });
    assert.deepEqual(await P.runProfileLearn(throwing.input), {
        ok: false,
        kind: 'request_failed',
    });
    assert.equal(throwing.calls.chat.length, 1);

    for (const text of ['', '   ', '```\n新画像\n```', 'x'.repeat(12001)]) {
        const invalid = learnHarness({ chat: () => ({ ok: true, text }) });
        assert.deepEqual(await P.runProfileLearn(invalid.input), {
            ok: false,
            kind: 'invalid_output',
        });
        assert.equal(invalid.calls.chat.length, 1);
    }
});

test('runProfileLearn rejects missing budget, model, hooks and invalid input before I/O', async () => {
    const noBudget = learnHarness({ input: { requestTokenBudget: undefined } });
    assert.deepEqual(await P.runProfileLearn(noBudget.input), {
        ok: false,
        kind: 'count_unavailable',
    });
    assert.equal(noBudget.calls.count.length, 0);
    assert.equal(noBudget.calls.chat.length, 0);

    const noModel = learnHarness({ input: { model: '' } });
    assert.equal((await P.runProfileLearn(noModel.input)).kind, 'request_invalid');
    assert.equal(noModel.calls.count.length, 0);

    const badScope = learnHarness({ input: { scope: 'other' } });
    assert.equal((await P.runProfileLearn(badScope.input)).kind, 'request_invalid');
    assert.equal(badScope.calls.count.length, 0);

    const badReserve = learnHarness({ input: { outputReserve: -1 } });
    assert.equal((await P.runProfileLearn(badReserve.input)).kind, 'request_invalid');
    assert.equal(badReserve.calls.count.length, 0);

    assert.equal((await P.runProfileLearn(null)).kind, 'request_invalid');
});
