'use strict';

// B2 防截断分节的纯逻辑锁定：一次出题提示词、预设条目模型、校验器、一次出题
// 解析、结构层指纹、守卫矩阵、custom_include_body 合并、custom_exclude_body
// 拼接、缓存、面板五态。规格正本：plan/st-plugin-binding/plugin-batch.md B2 节
// （2026-12-19 修订）。

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let L;

before(async () => {
    L = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'logic.mjs')));
});

function entry(name, content, enabled) {
    return { name, content, enabled: enabled === true };
}

// 缓存条目要记条目序列，所以缓存用例的条目带 identifier（真实条目都来自
// presetEntries，identifier 必有）。
function idEntry(identifier, content, enabled) {
    return { identifier, name: identifier, content, enabled: enabled === true };
}

// ===== 一次出题提示词 =====

// plugin-batch.md B2 节「提示词全文」逐字（占位行代入 temperature 预设与两个条目）。
const EXPECTED_PLAN_PROMPT = `你是分节配置器。你的输出会作为节名单交给网关：网关把单次回复
按清单拆成多节，逐节生成、逐节交付给用户（每节约 800–1000 字），
使长回复不被截断、用户也无需等整篇写完。

依据该预设做两件事：
- 节名单：节数按预设对单次回复体量的要求估算——总字数除以每节约
  900 字、向上取整，预设要求的固定部件（总结、选项等）计入总长；
  节名描述该节承担的写作任务（铺垫、推进、收束一类），不写具体剧情
  与专名——保持通用，预设内容小幅调整时名单依然适用；按叙事顺序
  排列，覆盖从开场到收束。
- 条目分层：对下面条目清单（含已关闭的）逐条判断——修改或开关该
  条目之后，现有的节名单是否需要重新规划？需要 → structural；
  不需要 → content。（典型 structural：约定回复组成/固定部件、长度、
  思考步骤、输出格式的条目。）

只输出 JSON。layers 的键＝条目编号，值只能是 structural 或 content；
只需列出判为 content 的条目，未列出的按 structural 处理：
{"sections":["节名1","节名2"],"layers":{"3":"content","17":"content"}}

预设设置（原样，可能被截断，≤8000 字符，截断处以〔已截断〕标记）：
"""
{"temperature":0.7}
"""

条目清单（含已关闭；方括号里是条目编号；启用条目优先保留；放不下的
条目不列出，截断处以〔已截断〕标记）：
"""
[1]（启用）Enabled：enabled-content
[0]（关闭）Disabled：disabled-content
"""`;

test('the fixed prompt text matches the design document verbatim', () => {
    const entries = [
        entry('Disabled', 'disabled-content', false),
        entry('Enabled', 'enabled-content', true),
    ];
    assert.equal(L.buildPlanPrompt({ temperature: 0.7 }, entries).prompt, EXPECTED_PLAN_PROMPT);
});

test('plan prompt keeps the fixed spec text and numbers entries by stable index', () => {
    const entries = [
        entry('Disabled', 'disabled-content', false),
        entry('Enabled', 'enabled-content', true),
    ];
    const { prompt } = L.buildPlanPrompt({ temperature: 0.8 }, entries);
    assert.ok(prompt.startsWith('你是分节配置器。你的输出会作为节名单交给网关：网关把单次回复\n'));
    assert.ok(prompt.includes('依据该预设做两件事：'));
    assert.ok(prompt.includes('{"sections":["节名1","节名2"],"layers":{"3":"content","17":"content"}}'));
    // 编号＝稳定下标（含已关闭条目），启用条目只是排在前面。
    assert.ok(prompt.includes('[1]（启用）Enabled：enabled-content'));
    assert.ok(prompt.includes('[0]（关闭）Disabled：disabled-content'));
    assert.ok(prompt.indexOf('[1]（启用）') < prompt.indexOf('[0]（关闭）'));
});

test('plan prompt serializes the preset settings as-is without prompts/prompt_order', () => {
    const preset = {
        temperature: 0.7,
        custom_url: 'https://example.invalid/secret',
        prompts: [{ identifier: 'main', name: 'Main', content: 'MAIN-CONTENT' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
    };
    const { prompt } = L.buildPlanPrompt(preset, L.presetEntries(preset));
    assert.ok(prompt.includes('"temperature":0.7'));
    // 不脱敏、不剔除字段：预设设置原样进提示词（README 已披露会发往 api.apercus.ai）。
    assert.ok(prompt.includes('"custom_url":"https://example.invalid/secret"'));
    // prompts / prompt_order 不重复放：条目在第三段原样列出。
    assert.equal(prompt.includes('"prompts"'), false);
    assert.equal(prompt.includes('"prompt_order"'), false);
    assert.ok(prompt.includes('[0]（启用）Main：MAIN-CONTENT'));
});

test('plan prompt does not filter keys: whatever the preset holds goes out untouched', () => {
    // 产品负责人 2026-12-24：发什么由用户的预设决定，插件不替用户挑——既没有
    // 「只发这些键」的名单，也没有「不发这些键」的名单。这里钉住：不认识的键也原样发。
    const preset = {
        temperature: 0.9,
        names_behavior: 1,
        some_future_setting: 'FUTURE-VALUE-123',
        prompts: [{ identifier: 'main', name: 'Main', content: 'MAIN-CONTENT' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
    };
    const { prompt } = L.buildPlanPrompt(preset, L.presetEntries(preset));
    assert.ok(prompt.includes('"temperature":0.9'));
    assert.ok(prompt.includes('"names_behavior":1'));
    assert.ok(prompt.includes('"some_future_setting":"FUTURE-VALUE-123"'));
    for (const name of ['ANTITRUNC_PRESET_SETTING_KEYS', 'ANTITRUNC_CONNECTION_SETTING_KEYS']) {
        assert.equal(Object.hasOwn(L, name), false, name);
    }
});

test('plan prompt caps the settings block at 8000 characters and marks truncation', () => {
    const preset = { wi_format: 'x'.repeat(L.ANTITRUNC_SETTINGS_INPUT_MAX_CHARS + 500) };
    const { prompt } = L.buildPlanPrompt(preset, []);
    // 设置段被截到 8000 字符（序列化前缀占几个字符），并带截断标记。
    assert.ok(prompt.includes('x'.repeat(L.ANTITRUNC_SETTINGS_INPUT_MAX_CHARS - 20)));
    assert.equal(prompt.includes('x'.repeat(L.ANTITRUNC_SETTINGS_INPUT_MAX_CHARS + 500)), false);
    // 截断标记在设置段的三引号之内。
    assert.ok(prompt.includes(`x${L.ANTITRUNC_TRUNCATED_MARK}\n"""`));
});

test('plan prompt drops entries that do not fit and marks truncation', () => {
    const entries = [
        entry('Enabled First', 'E'.repeat(20000), true),
        entry('Disabled Tail', 'D'.repeat(40000), false),
    ];
    const result = L.buildPlanPrompt({}, entries);
    assert.ok(result.prompt.includes('[0]（启用）Enabled First：'));
    assert.equal(result.prompt.includes('Disabled Tail'), false);
    // 钉住条目清单自己的截断标记（固定说明里也有该词，所以看结尾）。
    assert.ok(result.prompt.endsWith(`${L.ANTITRUNC_TRUNCATED_MARK}\n"""`));
    // 截断点及其后的条目全部标记：解析时强制 structural。
    assert.deepEqual(result.truncatedIndexes, [1]);
});

test('plan prompt stays within 32768 characters and 60KiB after JSON escaping', () => {
    // 最坏情况：中文设置段 + 大量中文条目。JSON 不转义 CJK，每字 3 字节，
    // 所以 60KiB 会先于 32768 字符触发。
    const prompts = [];
    const order = [];
    for (let index = 0; index < 200; index += 1) {
        prompts.push({ identifier: `p${index}`, name: `条目${index}`, content: '汉'.repeat(500) });
        order.push({ identifier: `p${index}`, enabled: index % 2 === 0 });
    }
    const preset = {
        temperature: 0.7,
        wi_format: '设'.repeat(30000),
        prompts,
        prompt_order: [{ character_id: 100001, order }],
    };
    const entries = L.presetEntries(preset);
    assert.equal(entries.length, 200);
    const { prompt } = L.buildPlanPrompt(preset, entries);
    assert.ok(prompt.length <= L.ANTITRUNC_PLAN_PROMPT_MAX_CHARS, `chars ${prompt.length}`);
    const escapedBytes = Buffer.byteLength(JSON.stringify(prompt), 'utf8');
    assert.ok(escapedBytes <= L.ANTITRUNC_PLAN_PROMPT_MAX_ESCAPED_BYTES, `bytes ${escapedBytes}`);
    // 最坏情况下模型名（≤512）与 JSON 外壳仍让完整请求体 ≤64KiB。
    const body = JSON.stringify({ model: 'm'.repeat(512), prompt });
    assert.ok(Buffer.byteLength(body, 'utf8') <= 64 * 1024, `body ${Buffer.byteLength(body)}`);
});

test('a plain ASCII preset is not over-truncated by the escaped-byte budget', () => {
    const entries = [entry('A', 'a'.repeat(100), true), entry('B', 'b', false)];
    const { prompt, truncatedIndexes } = L.buildPlanPrompt({ temperature: 1 }, entries);
    assert.deepEqual(truncatedIndexes, []);
    assert.ok(prompt.includes('[0]（启用）A：'));
    assert.ok(prompt.includes('[1]（关闭）B：b'));
});

test('a pure ASCII preset over 32768 characters is cut at the character budget', () => {
    // ASCII 不触发 60KiB，字符上限先到：总量 40000 字符 > 32768。
    const entries = [entry('Long', 'a'.repeat(40000), true)];
    const { prompt, truncatedIndexes } = L.buildPlanPrompt({}, entries);
    assert.ok(prompt.length <= L.ANTITRUNC_PLAN_PROMPT_MAX_CHARS, `chars ${prompt.length}`);
    assert.ok(prompt.endsWith(`${L.ANTITRUNC_TRUNCATED_MARK}\n"""`));
    assert.deepEqual(truncatedIndexes, [0]);
});

test('the settings cut never splits a surrogate pair', () => {
    // 序列化前缀 `{"wi_format":"` 占 14 个单元（长度按实际序列化结果算）；emoji 的
    // 高代理项放在第 8000 个单元上：硬切会留下孤立代理项。
    const prefixLength = JSON.stringify({ wi_format: '' }).length - 2;
    const lead = L.ANTITRUNC_SETTINGS_INPUT_MAX_CHARS - 1 - prefixLength;
    const preset = { wi_format: `${'a'.repeat(lead)}😀${'b'.repeat(100)}` };
    const { prompt } = L.buildPlanPrompt(preset, []);
    assert.ok(prompt.includes(`${'a'.repeat(lead)}${L.ANTITRUNC_TRUNCATED_MARK}`));
    // 没有孤立代理项（高代理项后必须跟低代理项，低代理项前必须有高代理项）。
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(prompt), false);
    assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(prompt), false);
});



test('presetEntries follows the ST 1.17 prompt_order execution order (identifier is the stable key)', () => {
    const preset = {
        prompts: [
            { identifier: 'main', name: 'Main', role: 'system', content: 'hello' },
            { identifier: 'chatHistory', name: 'Chat History', marker: true },
            { identifier: 'extra', name: 'Extra', role: 'system', content: 'x' },
        ],
        prompt_order: [
            {
                character_id: 100000,
                order: [{ identifier: 'main', enabled: false }],
            },
            {
                character_id: 100001,
                order: [
                    // prompts 数组顺序是 main/chatHistory/extra；执行顺序由本槽
                    // 决定：chatHistory 在前，main 在后；extra 未列出 = 不执行。
                    { identifier: 'chatHistory', enabled: false },
                    { identifier: 'main', enabled: true },
                ],
            },
        ],
    };
    assert.deepEqual(L.presetEntries(preset), [
        { identifier: 'chatHistory', name: 'Chat History', content: '', enabled: false },
        { identifier: 'main', name: 'Main', content: 'hello', enabled: true },
    ]);
});

test('presetEntries fails closed on any unexpected shape, dangling identifier, or duplicate', () => {
    const validOrder = [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }];
    const validPrompt = [{ identifier: 'main', name: 'Main', content: 'x' }];
    const cases = [
        null,
        {},
        { prompts: [], prompt_order: validOrder },
        { prompts: 'nope', prompt_order: validOrder },
        { prompts: validPrompt },
        { prompts: validPrompt, prompt_order: {} },
        { prompts: validPrompt, prompt_order: [{ character_id: 100000, order: [] }] },
        { prompts: validPrompt, prompt_order: [{ character_id: 100001, order: 'nope' }] },
        { prompts: validPrompt, prompt_order: [{ character_id: 100001, order: [null] }] },
        { prompts: validPrompt, prompt_order: [{ character_id: 100001, order: [{ identifier: '', enabled: true }] }] },
        { prompts: validPrompt, prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: 'yes' }] }] },
        { prompts: [null], prompt_order: validOrder },
        { prompts: [{ identifier: '', name: 'Main', content: 'x' }], prompt_order: validOrder },
        { prompts: [{ identifier: 'main', name: '', content: 'x' }], prompt_order: validOrder },
        { prompts: [{ identifier: 'main', name: 'Main', content: 42 }], prompt_order: validOrder },
        { prompts: [{ identifier: 'main', name: 'Main', content: 'a' }, { identifier: 'main', name: 'Other', content: 'b' }], prompt_order: validOrder },
        // prompt_order 指向不存在的 identifier / 同一 identifier 重复出现。
        { prompts: validPrompt, prompt_order: [{ character_id: 100001, order: [{ identifier: 'missing', enabled: true }] }] },
        { prompts: validPrompt, prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'main', enabled: false }] }] },
    ];
    for (const preset of cases) {
        assert.deepEqual(L.presetEntries(preset), [], JSON.stringify(preset));
    }
});

// ===== 不脱敏（2026-12-19 修订）=====

test('preset redaction helpers are gone: preset content goes to the prompt as-is', () => {
    for (const name of ['redactPresetForSummary', 'redactSecretPatterns', 'redactEntryText']) {
        assert.equal(Object.hasOwn(L, name), false, name);
    }
    // 不脱敏、不筛键：预设设置与条目内容里长得像凭据的字符串原样进提示词，不做任何遮盖。
    const preset = {
        api_key: 'sk-live-abcdef123456',
        prompts: [{ identifier: 'main', name: 'Main', content: 'token-live-987654321' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
    };
    const { prompt } = L.buildPlanPrompt(preset, L.presetEntries(preset));
    assert.ok(prompt.includes('sk-live-abcdef123456'));
    assert.ok(prompt.includes('token-live-987654321'));
});

// ===== 节名单校验（只经 parsePlan） =====

// 节名单没有单独的解析入口：一次出题同时解析 sections 与 layers，sections 的
// 契约校验只在 parsePlan 里走。这几条只看 sections，所以合法输入都带一个空的
// layers；layers 自己的用例在下一节。
const planText = (sections) => JSON.stringify({ sections, layers: {} });

test('parsePlan accepts plain and fenced JSON sections, trims, and drops empty strings', () => {
    const plain = L.parsePlan(planText(['  A  ', '', 'B']), []);
    assert.deepEqual(plain, { ok: true, reason: null, sections: ['A', 'B'], layers: {} });

    const fenced = L.parsePlan(`\`\`\`json\n${planText(['A', 'B'])}\n\`\`\``, []);
    assert.deepEqual(fenced, { ok: true, reason: null, sections: ['A', 'B'], layers: {} });

    const tildes = L.parsePlan(`~~~\n${planText(['A', 'B'])}\n~~~`, []);
    assert.deepEqual(tildes, { ok: true, reason: null, sections: ['A', 'B'], layers: {} });
});

test('parsePlan enforces 2..16 unique sections and 64 UTF-8 bytes each', () => {
    const sixteen = Array.from({ length: 16 }, (_, index) => `S${index}`);
    assert.equal(L.parsePlan(planText(sixteen), []).ok, true);
    assert.equal(L.parsePlan(planText([...sixteen, 'S16']), []).ok, false);
    assert.equal(L.parsePlan(planText(['only-one']), []).ok, false);
    assert.equal(L.parsePlan(planText(['A', 'B', 'A']), []).ok, false);

    const at64 = 'a'.repeat(64);
    assert.equal(L.parsePlan(planText(['A', at64]), []).ok, true);
    assert.equal(L.parsePlan(planText(['A', 'a'.repeat(65)]), []).ok, false);

    // UTF-8 字节按编码计：21 个汉字 = 63B 通过；22 个 = 66B 拒绝。
    assert.equal(L.parsePlan(planText(['A', '汉'.repeat(21)]), []).ok, true);
    assert.equal(L.parsePlan(planText(['A', '汉'.repeat(22)]), []).ok, false);

    const allEmpty = L.parsePlan(planText(['', '  ', '\t']), []);
    assert.equal(allEmpty.ok, false);
    assert.deepEqual(allEmpty.sections, []);
});

test('parsePlan reports every malformed sections shape without inventing a fallback list', () => {
    const cases = [
        [null, 'sections_not_text'],
        ['', 'sections_empty'],
        ['{not json', 'sections_json_invalid'],
        ['[]', 'sections_shape_invalid'],
        ['{"sections":"A"}', 'sections_shape_invalid'],
        ['{"sections":[1,2]}', 'sections_item_invalid'],
    ];
    for (const [text, reason] of cases) {
        const parsed = L.parsePlan(text, []);
        assert.equal(parsed.ok, false, String(text));
        assert.equal(parsed.reason, reason, String(text));
        assert.deepEqual(parsed.sections, [], String(text));
    }
    assert.equal(Object.hasOwn(L, 'ANTITRUNC_FALLBACK_SECTIONS'), false);
    // 节名单没有单独的解析入口（旧 parseSections 已删），只能经 parsePlan。
    assert.equal(Object.hasOwn(L, 'parseSections'), false);
});

// ===== 一次出题响应解析 =====

test('parsePlan accepts fenced JSON with sections and layers', () => {
    const entries = [entry('A', 'ca', true), entry('B', 'cb', true), entry('C', 'cc', false)];
    const parsed = L.parsePlan(
        '```json\n{"sections":["开场","收束"],"layers":{"0":"content","1":"structural"}}\n```',
        entries,
    );
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.sections, ['开场', '收束']);
    assert.deepEqual(parsed.layers, { '0': 'content', '1': 'structural', '2': 'structural' });
});

test('parsePlan treats illegal, out-of-range, and unlisted layers as structural without error', () => {
    const entries = [entry('A', 'a', true), entry('B', 'b', true)];
    const parsed = L.parsePlan(
        '{"sections":["A","B"],"layers":{"0":"bogus","1":42,"99":"content","-1":"content","Unknown":"content"}}',
        entries,
    );
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.layers, { '0': 'structural', '1': 'structural' });
    assert.equal(Object.hasOwn(parsed.layers, '99'), false);
});

test('parsePlan gives duplicate-name entries their own chapter by number', () => {
    const entries = [entry('Dup', 'one', true), entry('Dup', 'two', false)];
    const parsed = L.parsePlan('{"sections":["A","B"],"layers":{"1":"content"}}', entries);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.layers, { '0': 'structural', '1': 'content' });
});

test('parsePlan forces truncated entries to structural even if the model labels them', () => {
    const entries = [entry('A', 'a', true), entry('B', 'b', false)];
    const parsed = L.parsePlan('{"sections":["A","B"],"layers":{"0":"content","1":"content"}}', entries, {
        truncatedIndexes: [0],
    });
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.layers, { '0': 'structural', '1': 'content' });
});

test('parsePlan errors only on JSON failure, invalid sections, or missing/non-object layers', () => {
    const entries = [entry('A', 'a', true)];
    const cases = [
        [null, 'sections_not_text'],
        ['', 'sections_empty'],
        ['{bad', 'sections_json_invalid'],
        ['{"layers":{}}', 'sections_shape_invalid'],
        ['{"sections":["only-one"],"layers":{}}', 'sections_too_few'],
        ['{"sections":["A","A"],"layers":{}}', 'sections_duplicate'],
        ['{"sections":["A","B"]}', 'layers_shape_invalid'],
        ['{"sections":["A","B"],"layers":[]}', 'layers_shape_invalid'],
        ['{"sections":["A","B"],"layers":"x"}', 'layers_shape_invalid'],
        ['[]', 'sections_shape_invalid'],
    ];
    for (const [text, reason] of cases) {
        const parsed = L.parsePlan(text, entries);
        assert.equal(parsed.ok, false, String(text));
        assert.equal(parsed.reason, reason, String(text));
        assert.deepEqual(parsed.sections, [], String(text));
    }
});

test('isValidSectionList enforces the same contract on cached lists', () => {
    assert.equal(L.isValidSectionList(['A', 'B']), true);
    assert.equal(L.isValidSectionList([' A', 'B']), false);
    assert.equal(L.isValidSectionList(['A']), false);
    assert.equal(L.isValidSectionList(['A', 'A']), false);
    assert.equal(L.isValidSectionList(['A', 'a'.repeat(65)]), false);
    assert.equal(L.isValidSectionList('nope'), false);
});

// ===== 结构层指纹 =====

test('structural fingerprint ignores content-layer edits and follows structural edits', async () => {
    const layers = { '0': 'structural', '1': 'content' };
    const before = [entry('A', 'alpha', true), entry('B', 'beta', true)];
    const beforeStructural = await L.structuralFingerprint(before, layers);
    assert.match(beforeStructural, /^[0-9a-f]{64}$/);

    const contentEdit = [entry('A', 'alpha', true), entry('B', 'beta-changed', true)];
    assert.equal(await L.structuralFingerprint(contentEdit, layers), beforeStructural);

    const structuralEdit = [entry('A', 'alpha-changed', true), entry('B', 'beta-changed', true)];
    assert.notEqual(await L.structuralFingerprint(structuralEdit, layers), beforeStructural);
});

test('fingerprints include prompt_order sequence: pure reorder changes the structural fingerprint (U5)', async () => {
    const prompts = [
        { identifier: 'main', name: 'Main', content: 'main-content' },
        { identifier: 'style', name: 'Style', content: 'style-content' },
    ];
    const presetA = {
        prompts,
        prompt_order: [{ character_id: 100001, order: [
            { identifier: 'main', enabled: true },
            { identifier: 'style', enabled: true },
        ] }],
    };
    const presetB = {
        prompts,
        prompt_order: [{ character_id: 100001, order: [
            { identifier: 'style', enabled: true },
            { identifier: 'main', enabled: true },
        ] }],
    };
    const entriesA = L.presetEntries(presetA);
    const entriesB = L.presetEntries(presetB);
    assert.deepEqual(entriesA.map((entry) => entry.identifier), ['main', 'style']);
    assert.deepEqual(entriesB.map((entry) => entry.identifier), ['style', 'main']);
    // 名称/内容/启用完全不变，只有执行顺序变化。
    const layers = { '0': 'structural', '1': 'structural' };
    assert.notEqual(await L.structuralFingerprint(entriesA, layers), await L.structuralFingerprint(entriesB, layers));
});

test('structural fingerprint excludes disabled entries and defaults unknown entries to structural', async () => {
    const layers = { '0': 'structural', '1': 'content' };
    const enabled = [entry('A', 'alpha', true), entry('B', 'beta', true)];
    const disabled = [entry('A', 'alpha', false), entry('B', 'beta', true)];
    assert.notEqual(await L.structuralFingerprint(disabled, layers), await L.structuralFingerprint(enabled, layers));

    const newEntry = [...enabled, entry('New', 'gamma', true)];
    assert.notEqual(await L.structuralFingerprint(newEntry, layers), await L.structuralFingerprint(enabled, layers));

    const newDisabled = [...enabled, entry('New', 'gamma', false)];
    assert.equal(await L.structuralFingerprint(newDisabled, layers), await L.structuralFingerprint(enabled, layers));

    // 重名条目按编号各盖各章：编号 1 标 content 时只排除第二项。
    const dup = [entry('Dup', 'one', true), entry('Dup', 'two', true)];
    assert.notEqual(
        await L.structuralFingerprint(dup, { '0': 'structural', '1': 'content' }),
        await L.structuralFingerprint(dup, { '0': 'structural', '1': 'structural' }),
    );
    // 未标注编号一律 structural。
    assert.equal(
        await L.structuralFingerprint(dup, { '0': 'structural' }),
        await L.structuralFingerprint(dup, { '0': 'structural', '1': 'structural' }),
    );
});

test('fingerprints are unambiguous across name/content boundaries', async () => {
    const layers = { '0': 'structural' };
    assert.notEqual(
        await L.structuralFingerprint([entry('a', 'bc', true)], layers),
        await L.structuralFingerprint([entry('ab', 'c', true)], layers),
    );
});

test('fingerprints fail closed when crypto.subtle is unavailable', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    try {
        Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
        assert.equal(await L.structuralFingerprint([entry('A', 'a', true)], { '0': 'structural' }), null);
    } finally {
        Object.defineProperty(globalThis, 'crypto', descriptor);
    }
});

// ===== 守卫矩阵 =====

test('guard matrix no longer blocks tool-declaration fields (they are stripped)', () => {
    assert.deepEqual(
        L.checkAntitruncGuards({ messages: [{ role: 'user', content: 'x' }] }),
        { ok: true, reason: null },
    );
    for (const key of ['tools', 'functions', 'function_call', 'response_format', 'json_schema', 'tool_choice']) {
        const result = L.checkAntitruncGuards({ [key]: [], messages: [{ role: 'user' }] });
        assert.equal(result.ok, true, key);
    }
});

test('guard matrix: tool_choice alone does not trigger the abandon set', () => {
    assert.deepEqual(
        L.checkAntitruncGuards({ tool_choice: 'auto', messages: [{ role: 'user' }] }),
        { ok: true, reason: null },
    );
    assert.deepEqual(
        L.checkAntitruncGuards({ tool_choice: { type: 'function' }, messages: [{ role: 'user' }] }),
        { ok: true, reason: null },
    );
});

test('guard matrix: n must be literal 1; messages are required by default but optional in merged bodies', () => {
    assert.equal(L.checkAntitruncGuards({ n: 1, messages: [] }).ok, false);
    assert.equal(L.checkAntitruncGuards({ n: 1, messages: [{ role: 'user' }] }).ok, true);
    assert.equal(L.checkAntitruncGuards({ n: undefined, messages: [{ role: 'user' }] }).ok, true);
    assert.equal(L.checkAntitruncGuards({ n: 2, messages: [{ role: 'user' }] }).ok, false);
    assert.equal(L.checkAntitruncGuards({ n: '1', messages: [{ role: 'user' }] }).ok, false);
    assert.equal(L.checkAntitruncGuards({ n: 0, messages: [{ role: 'user' }] }).ok, false);

    // generate_data 口径：missing / non-array / empty 都触发。
    for (const settings of [{}, { messages: undefined }, { messages: [] }, { messages: 'nope' }, { messages: null }]) {
        assert.equal(L.checkAntitruncGuards(settings).ok, false, JSON.stringify(settings));
        assert.equal(L.checkAntitruncGuards(settings).reason, 'antitrunc_guard_messages', JSON.stringify(settings));
    }
    assert.deepEqual(
        L.checkAntitruncGuards({ messages: [{ role: 'user' }] }),
        { ok: true, reason: null },
    );

    // 合并体口径：messages 可以缺席；只有“存在但非法”才触发。
    assert.deepEqual(L.checkAntitruncGuards({}, { requireMessages: false }), { ok: true, reason: null });
    assert.equal(L.checkAntitruncGuards({ messages: [] }, { requireMessages: false }).ok, false);
    assert.equal(L.checkAntitruncGuards({ messages: 'nope' }, { requireMessages: false }).ok, false);
    assert.equal(L.checkAntitruncGuards({ messages: undefined }, { requireMessages: false }).ok, false);
    assert.equal(L.checkAntitruncGuards(null).ok, false);
});

// ===== custom_include_body 合并 =====

const SECTIONS = ['开场', '推进', '收束'];

test('merge writes the two keys into an empty body and preserves user fields', () => {
    const empty = L.mergeAntitruncBody('', SECTIONS);
    assert.equal(empty.ok, true);
    const emptyBody = JSON.parse(empty.body);
    assert.equal(emptyBody[L.ANTITRUNC_BODY_FLAG], true);
    assert.deepEqual(emptyBody[L.ANTITRUNC_BODY_SECTIONS], SECTIONS);

    const withUser = L.mergeAntitruncBody('{"temperature":0.5,"stop":["x"]}', SECTIONS);
    assert.equal(withUser.ok, true);
    const userBody = JSON.parse(withUser.body);
    assert.equal(userBody.temperature, 0.5);
    assert.deepEqual(userBody.stop, ['x']);
    assert.equal(userBody[L.ANTITRUNC_BODY_FLAG], true);
});

test('merge removes the plugin old keys and is idempotent for identical values', () => {
    const existing = JSON.stringify({
        [L.ANTITRUNC_BODY_FLAG]: true,
        [L.ANTITRUNC_BODY_SECTIONS]: SECTIONS.slice(),
        keep: 'me',
    });
    const once = L.mergeAntitruncBody(existing, SECTIONS, { lastInjectedBody: existing });
    assert.equal(once.ok, true);
    const body = JSON.parse(once.body);
    assert.equal(body.keep, 'me');
    assert.equal(Object.keys(body).filter((key) => key === L.ANTITRUNC_BODY_FLAG).length, 1);
    assert.deepEqual(body[L.ANTITRUNC_BODY_SECTIONS], SECTIONS);

    const twice = L.mergeAntitruncBody(once.body, SECTIONS, { lastInjectedBody: once.body });
    assert.equal(twice.ok, true);
    assert.deepEqual(JSON.parse(twice.body), body);
});

test('merge treats the exact last-injected body as plugin-owned and rewrites it (U6)', () => {
    const cases = [
        JSON.stringify({ [L.ANTITRUNC_BODY_FLAG]: false, [L.ANTITRUNC_BODY_SECTIONS]: SECTIONS }),
        JSON.stringify({ [L.ANTITRUNC_BODY_FLAG]: true, [L.ANTITRUNC_BODY_SECTIONS]: ['旧名单'] }),
        JSON.stringify({ [L.ANTITRUNC_BODY_SECTIONS]: 'not-an-array' }),
        JSON.stringify({ [L.ANTITRUNC_BODY_SECTIONS]: '' }),
        JSON.stringify({ [L.ANTITRUNC_BODY_FLAG]: 'yes' }),
    ];
    for (const existing of cases) {
        const merged = L.mergeAntitruncBody(existing, SECTIONS, { lastInjectedBody: existing });
        assert.equal(merged.ok, true, existing);
        assert.equal(merged.skipped, false, existing);
        const body = JSON.parse(merged.body);
        assert.equal(body[L.ANTITRUNC_BODY_FLAG], true, existing);
        assert.deepEqual(body[L.ANTITRUNC_BODY_SECTIONS], SECTIONS, existing);
    }
});

test('merge does not strip user-owned same-name keys with different values (U6)', () => {
    const userBody = JSON.stringify({
        temperature: 0.9,
        [L.ANTITRUNC_BODY_FLAG]: true,
        [L.ANTITRUNC_BODY_SECTIONS]: ['用户名单'],
    });
    const merged = L.mergeAntitruncBody(userBody, SECTIONS);
    assert.equal(merged.ok, false);
    assert.equal(merged.skipped, true);
    assert.equal(merged.reason, 'antitrunc_body_user_override');
    assert.equal(merged.body, userBody);

    // lastInjectedBody 不同（插件重载/内存丢失）也按用户内容处理。
    const fromOtherPluginRun = JSON.stringify({
        [L.ANTITRUNC_BODY_FLAG]: true,
        [L.ANTITRUNC_BODY_SECTIONS]: ['旧名单'],
    });
    const other = L.mergeAntitruncBody(fromOtherPluginRun, SECTIONS, { lastInjectedBody: '{"other":true}' });
    assert.equal(other.ok, false);
    assert.equal(other.reason, 'antitrunc_body_user_override');
    assert.equal(other.body, fromOtherPluginRun);

    // 同名键值已等于本次名单：幂等放行，且不重写用户格式。
    const already = JSON.stringify({
        keep: 'me',
        [L.ANTITRUNC_BODY_FLAG]: true,
        [L.ANTITRUNC_BODY_SECTIONS]: SECTIONS,
    });
    const idempotent = L.mergeAntitruncBody(already, SECTIONS);
    assert.equal(idempotent.ok, true);
    assert.equal(idempotent.body, already);
});

test('merge updates a stale old section list instead of misreading it as a user key', () => {
    const oldBody = JSON.stringify({
        temperature: 0.7,
        [L.ANTITRUNC_BODY_FLAG]: true,
        [L.ANTITRUNC_BODY_SECTIONS]: ['旧-A', '旧-B'],
    });
    const merged = L.mergeAntitruncBody(oldBody, SECTIONS, { lastInjectedBody: oldBody });
    assert.equal(merged.ok, true);
    const body = JSON.parse(merged.body);
    assert.equal(body.temperature, 0.7);
    assert.deepEqual(body[L.ANTITRUNC_BODY_SECTIONS], SECTIONS);
});

test('merge refuses invalid JSON and invalid section lists without writing', () => {
    const invalidJson = L.mergeAntitruncBody('{not json', SECTIONS);
    assert.equal(invalidJson.ok, false);
    assert.equal(invalidJson.skipped, true);
    assert.equal(invalidJson.reason, 'antitrunc_body_unparseable');

    for (const sections of [null, [], ['only-one'], ['A', 'A'], ['A', 'a'.repeat(65)]]) {
        const merged = L.mergeAntitruncBody('{}', sections);
        assert.equal(merged.ok, false);
        assert.equal(merged.reason, 'antitrunc_sections_invalid');
    }
});

test('merge no longer refuses tool-declaration fields in the user body, but still refuses n/messages', () => {
    const merged = L.mergeAntitruncBody('{"tools":[{"type":"function"}]}', SECTIONS);
    assert.equal(merged.ok, true);
    assert.equal(JSON.parse(merged.body).tools.length, 1);

    for (const [body, reason] of [
        ['{"n":2}', 'antitrunc_guard_n'],
        ['{"messages":[]}', 'antitrunc_guard_messages'],
        ['{"messages":"nope"}', 'antitrunc_guard_messages'],
    ]) {
        const result = L.mergeAntitruncBody(body, SECTIONS);
        assert.equal(result.ok, false, body);
        assert.equal(result.skipped, true, body);
        assert.equal(result.reason, reason, body);
    }
});

// ===== 插件旧键清理（评审 B）=====

test('hasAntitruncKeys only accepts JSON objects containing a plugin key', () => {
    assert.equal(L.hasAntitruncKeys(''), false);
    assert.equal(L.hasAntitruncKeys('   '), false);
    assert.equal(L.hasAntitruncKeys('nope'), false);
    assert.equal(L.hasAntitruncKeys('[]'), false);
    assert.equal(L.hasAntitruncKeys('null'), false);
    assert.equal(L.hasAntitruncKeys('{}'), false);
    assert.equal(L.hasAntitruncKeys('{"keep":1}'), false);
    assert.equal(L.hasAntitruncKeys(JSON.stringify({ [L.ANTITRUNC_BODY_FLAG]: false })), true);
    assert.equal(L.hasAntitruncKeys(JSON.stringify({ [L.ANTITRUNC_BODY_SECTIONS]: [] })), true);
});

test('stripAntitruncKeys removes plugin keys and keeps user fields; invalid input is untouched', () => {
    assert.equal(L.stripAntitruncKeys(''), '');
    assert.equal(L.stripAntitruncKeys('nope'), 'nope');
    assert.equal(L.stripAntitruncKeys('[]'), '[]');
    assert.equal(L.stripAntitruncKeys('{}'), '{}');
    assert.equal(L.stripAntitruncKeys('{"keep":1}'), '{"keep":1}');
    assert.equal(L.stripAntitruncKeys(JSON.stringify({ [L.ANTITRUNC_BODY_FLAG]: true })), '');
    assert.equal(L.stripAntitruncKeys(JSON.stringify({
        [L.ANTITRUNC_BODY_FLAG]: true,
        [L.ANTITRUNC_BODY_SECTIONS]: ['A', 'B'],
    })), '');
    assert.deepEqual(
        JSON.parse(L.stripAntitruncKeys(JSON.stringify({
            temperature: 0.5,
            [L.ANTITRUNC_BODY_FLAG]: true,
            stop: ['x'],
            [L.ANTITRUNC_BODY_SECTIONS]: ['A', 'B'],
        }))),
        { temperature: 0.5, stop: ['x'] },
    );
});

test('stripAntitruncKeys handles __proto__ without prototype pollution', () => {
    const body = '{"__proto__":{"polluted":true},"keep":1,"apercus_antitrunc":true}';
    const stripped = L.stripAntitruncKeys(body);
    const parsed = JSON.parse(stripped);
    assert.equal(parsed.keep, 1);
    assert.equal(Object.hasOwn(parsed, '__proto__'), true);
    assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
    assert.equal({}.polluted, undefined);
    assert.equal(Object.hasOwn(parsed, L.ANTITRUNC_BODY_FLAG), false);
});

test('isStaleAntitruncBody requires exact string equality (user edits are never stripped) (U6)', () => {
    const last = JSON.stringify({
        temperature: 0.5,
        [L.ANTITRUNC_BODY_FLAG]: true,
        [L.ANTITRUNC_BODY_SECTIONS]: ['A', 'B'],
    });
    assert.equal(L.isStaleAntitruncBody(last, last), true);

    // 键序不同/仅解析后等价的 body 不再算插件自有（严格相等才清理）。
    const reordered = `{ "apercus_antitrunc_sections":["A","B"],"temperature":0.5,"apercus_antitrunc":true }`;
    assert.equal(L.isStaleAntitruncBody(reordered, last), false);

    // 用户改动其他字段 → 不清理。
    const changed = JSON.stringify({
        temperature: 0.6,
        [L.ANTITRUNC_BODY_FLAG]: true,
        [L.ANTITRUNC_BODY_SECTIONS]: ['A', 'B'],
    });
    assert.equal(L.isStaleAntitruncBody(changed, last), false);

    // 当前 body 没有插件键 → 无需清理（不重写用户格式）。
    assert.equal(L.isStaleAntitruncBody('{"temperature":0.5}', last), false);
    // 非法/空值 → 不清理。
    assert.equal(L.isStaleAntitruncBody('{bad', last), false);
    assert.equal(L.isStaleAntitruncBody('', last), false);
    assert.equal(L.isStaleAntitruncBody(null, last), false);
    assert.equal(L.isStaleAntitruncBody(last, undefined), false);
});

// ===== 面板五态 + 地板 + 固定域 =====

test('panel state helper exposes five states and stable priority', () => {
    assert.deepEqual(L.antitruncPanelState({ cacheHit: true }), {
        state: '有效',
        message: '节名单有效，注入就绪。',
    });
    assert.equal(L.antitruncPanelState({ fingerprintExpired: true }).state, '过期');
    assert.equal(L.antitruncPanelState({ fingerprintExpired: true }).message,
        '预设结构已变动，点击重新生成；生成前防截断暂停。');
    assert.equal(L.antitruncPanelState({ generationFailed: true }).state, '生成失败');
    assert.equal(L.antitruncPanelState({ guardBlocked: true }).state, '守卫警告');
    assert.equal(L.antitruncPanelState({ guardBlocked: true }).message,
        '防截断不生效：检测到 网关放弃集字段。');
    assert.equal(L.antitruncPanelState({}).state, '未生成');
    assert.equal(L.antitruncPanelState(null).state, '未生成');

    // 守卫文案按 reason 显示具体字段（评审 I）。
    assert.equal(L.antitruncPanelState({
        guardBlocked: true, guardReason: 'antitrunc_guard_messages',
    }).message, '防截断不生效：检测到 messages（消息）缺失或为空。');
    assert.equal(L.antitruncPanelState({
        guardBlocked: true, guardReason: 'antitrunc_guard_n',
    }).message, '防截断不生效：检测到 n（候选数）不为 1。');

    // 优先级：守卫 > 失败 > 过期 > 有效 > 未生成。
    assert.equal(L.antitruncPanelState({
        guardBlocked: true, generationFailed: true, fingerprintExpired: true, cacheHit: true,
    }).state, '守卫警告');
    assert.equal(L.antitruncPanelState({
        generationFailed: true, fingerprintExpired: true, cacheHit: true,
    }).state, '生成失败');
    assert.equal(L.antitruncPanelState({ fingerprintExpired: true, cacheHit: true }).state, '过期');
});

test('guard message names the exact blocked field for the remaining reasons', () => {
    const expectations = {
        'antitrunc_guard_n': 'n（候选数）不为 1',
        'antitrunc_guard_messages': 'messages（消息）缺失或为空',
    };
    for (const [reason, label] of Object.entries(expectations)) {
        assert.equal(L.antitruncGuardMessage(reason), `防截断不生效：检测到 ${label}。`, reason);
        assert.equal(L.antitruncGuardMessage(reason).includes('函数调用开启'), false, reason);
    }
    assert.equal(L.antitruncGuardMessage('antitrunc_settings_invalid'),
        '防截断不生效：请求设置无法识别。');
    assert.equal(L.antitruncGuardMessage('unknown'), '防截断不生效：检测到 网关放弃集字段。');
    // 工具类字段已剥离，不再有专属文案。
    assert.equal(L.antitruncGuardMessage('antitrunc_guard_tools'), '防截断不生效：检测到 网关放弃集字段。');
    assert.equal(L.antitruncGuardField('antitrunc_guard_n'), 'n');
    assert.equal(L.antitruncGuardField('nope'), null);
});

test('max_tokens floor is sectionCount * 1200 + 2000', () => {
    assert.equal(L.antitruncFloorTokens(1), 3200);
    assert.equal(L.antitruncFloorTokens(2), 4400);
    assert.equal(L.antitruncFloorTokens(16), 21200);
    for (const value of [0, -1, 1.5, '2', null, undefined]) {
        assert.equal(L.antitruncFloorTokens(value), null);
    }
});

test('gateway custom target gate requires custom source and the fixed https host', () => {
    assert.equal(L.isGatewayCustomTarget({
        chat_completion_source: 'custom',
        custom_url: 'https://api.apercus.ai/v1',
    }), true);
    assert.equal(L.isGatewayCustomTarget({
        chat_completion_source: 'custom',
        custom_url: 'https://api.apercus.ai',
    }), true);
    assert.equal(L.isGatewayCustomTarget({
        chat_completion_source: 'openai',
        custom_url: 'https://api.apercus.ai/v1',
    }), false);
    assert.equal(L.isGatewayCustomTarget({
        chat_completion_source: 'custom',
        custom_url: 'https://api.apercus.ai.evil.example/v1',
    }), false);
    assert.equal(L.isGatewayCustomTarget({
        chat_completion_source: 'custom',
        custom_url: 'http://api.apercus.ai/v1',
    }), false);
    assert.equal(L.isGatewayCustomTarget({
        chat_completion_source: 'custom',
        custom_url: 'https://api.apercus.ai:8443/v1',
    }), false);
    assert.equal(L.isGatewayCustomTarget({
        chat_completion_source: 'custom',
        custom_url: 'https://user:pass@api.apercus.ai/v1',
    }), false);
    assert.equal(L.isGatewayCustomTarget({
        chat_completion_source: 'custom',
        custom_url: 'not a url',
    }), false);
    assert.equal(L.isGatewayCustomTarget(null), false);
});

test('cache lookup matches a preset entry only when its own layers reproduce the stored key', async () => {
    const entries = [idEntry('A', 'a', true), idEntry('B', 'b', true)];
    const layers = { '0': 'structural', '1': 'content' };
    const key = await L.structuralFingerprint(entries, layers);
    const cache = {};
    assert.equal(L.writeAntitruncCacheEntry(cache, key, {
        sections: SECTIONS,
        layers,
        identifiers: ['A', 'B'],
        presetName: 'Preset P',
        lastUsedAt: 100,
    }), true);
    const found = await L.findAntitruncCacheEntry(cache, 'Preset P', entries);
    assert.deepEqual(found, {
        key,
        cacheKey: key,
        sections: SECTIONS,
        layers,
        identifiers: ['A', 'B'],
    });
    found.sections[0] = 'mutated';
    found.identifiers[0] = 'mutated';
    assert.equal(cache[key].sections[0], '开场');
    assert.equal(cache[key].identifiers[0], 'A');

    // 结构层条目改动 → 不命中；改回原样 → 重新命中。
    const structurallyChanged = [idEntry('A', 'a-changed', true), idEntry('B', 'b', true)];
    assert.equal(await L.findAntitruncCacheEntry(cache, 'Preset P', structurallyChanged), null);
    assert.notEqual(await L.findAntitruncCacheEntry(cache, 'Preset P', entries), null);

    // 另一个预设即使条目相同也不命中同一条缓存。
    assert.equal(await L.findAntitruncCacheEntry(cache, 'Preset Q', entries), null);

    // 名单非法不写入。
    assert.equal(L.writeAntitruncCacheEntry(cache, 'key-3', {
        sections: ['bad'],
        layers,
        identifiers: ['A', 'B'],
        presetName: 'Preset P',
    }), false);
    // 没记条目序列、或序列不合法 → 不写入（查不到的条目不存）。
    assert.equal(L.writeAntitruncCacheEntry(cache, 'key-3', {
        sections: SECTIONS,
        layers,
        presetName: 'Preset P',
    }), false);
    assert.equal(L.writeAntitruncCacheEntry(cache, 'key-3', {
        sections: SECTIONS,
        layers,
        identifiers: ['A', ''],
        presetName: 'Preset P',
    }), false);
    assert.deepEqual(Object.keys(cache), [key]);
});

test('antitruncEntryIdentifiers and sameAntitruncEntrySequence fail closed on bad input', () => {
    const entries = [idEntry('A', 'a', true), idEntry('B', 'b', false)];
    assert.deepEqual(L.antitruncEntryIdentifiers(entries), ['A', 'B']);
    for (const bad of [null, undefined, [], 'AB', [entries[0], null], [entry('a', 'a', true)], [idEntry('', 'a', true)]]) {
        assert.equal(L.antitruncEntryIdentifiers(bad), null);
    }

    assert.equal(L.sameAntitruncEntrySequence(['A', 'B'], entries), true);
    const mismatches = [
        undefined, null, 'AB', [], ['A'], ['A', 'B', 'C'], ['B', 'A'], ['A', ''], ['A', 2],
    ];
    for (const stored of mismatches) {
        assert.equal(L.sameAntitruncEntrySequence(stored, entries), false, String(stored));
    }
    assert.equal(L.sameAntitruncEntrySequence(['A', 'B'], null), false);
    assert.equal(L.sameAntitruncEntrySequence(['A', 'B'], [entry('a', 'a', true)]), false);
});

// 内部复审（2026-12-24，中）：layers 按条目位置存。往内容层尾部插一个启用中的
// 新条目，它按位置顶替邻居的 content，结构层指纹却不变——只比指纹会命中旧条目，
// 新条目被当成已分层、也不提醒重新生成。
test('an inserted, deleted or reordered entry expires the cache even when the structural fingerprint is unchanged', async () => {
    const before = [idEntry('main', 'm', true), idEntry('style', 's', true), idEntry('note', 'n', true), idEntry('opt', 'o', false)];
    const layers = { '0': 'structural', '1': 'content', '2': 'content', '3': 'content' };
    const key = await L.structuralFingerprint(before, layers);
    const cache = {};
    assert.equal(L.writeAntitruncCacheEntry(cache, key, {
        sections: SECTIONS,
        layers,
        identifiers: ['main', 'style', 'note', 'opt'],
        presetName: 'Preset P',
    }), true);

    // 中间插入启用中的新条目：指纹确实不变（新条目按位置拿到 content），但不能命中。
    const inserted = [before[0], before[1], idEntry('new', 'x', true), before[2], before[3]];
    assert.equal(await L.structuralFingerprint(inserted, {
        '0': 'structural', '1': 'content', '2': 'content', '3': 'content', '4': 'content',
    }), key);
    assert.equal(await L.findAntitruncCacheEntry(cache, 'Preset P', inserted), null);

    // 删除、排序同理：位置变了就算过期，指纹相同也不算。
    const deleted = [before[0], before[1], before[3]];
    assert.equal(await L.structuralFingerprint(deleted, { '0': 'structural', '1': 'content', '2': 'content' }), key);
    assert.equal(await L.findAntitruncCacheEntry(cache, 'Preset P', deleted), null);

    const reordered = [before[1], before[0], before[2], before[3]];
    assert.equal(await L.structuralFingerprint(reordered, { '0': 'content', '1': 'structural', '2': 'content', '3': 'content' }), key);
    assert.equal(await L.findAntitruncCacheEntry(cache, 'Preset P', reordered), null);

    // 开关与改正文不改编号：序列一致，照旧交给结构层指纹判定。
    const toggled = [before[0], before[1], idEntry('note', 'n', false), before[3]];
    assert.notEqual(await L.findAntitruncCacheEntry(cache, 'Preset P', toggled), null);
    const contentEdited = [before[0], idEntry('style', 's-edited', true), before[2], before[3]];
    assert.notEqual(await L.findAntitruncCacheEntry(cache, 'Preset P', contentEdited), null);
    const structuralEdited = [idEntry('main', 'm-edited', true), before[1], before[2], before[3]];
    assert.equal(await L.findAntitruncCacheEntry(cache, 'Preset P', structuralEdited), null);

    // 本批之前写入的条目没记序列：一律算过期（用户重新生成一次即可）。
    assert.notEqual(await L.findAntitruncCacheEntry(cache, 'Preset P', before), null);
    delete cache[key].identifiers;
    assert.equal(await L.findAntitruncCacheEntry(cache, 'Preset P', before), null);
});

test('two presets with identical entries keep separate cache entries instead of overwriting', async () => {
    const entries = [idEntry('A', 'a', true), idEntry('B', 'b', true)];
    const layers = { '0': 'structural', '1': 'content' };
    const key = await L.structuralFingerprint(entries, layers);
    const cache = {};
    assert.equal(L.writeAntitruncCacheEntry(cache, key, {
        sections: ['P节一', 'P节二'],
        layers,
        identifiers: ['A', 'B'],
        presetName: 'Preset P',
        lastUsedAt: 100,
    }), true);
    assert.equal(L.writeAntitruncCacheEntry(cache, key, {
        sections: ['Q节一', 'Q节二'],
        layers,
        identifiers: ['A', 'B'],
        presetName: 'Preset Q',
        lastUsedAt: 200,
    }), true);
    // 两个预设各留一份，先写的没有被后写的覆盖。
    assert.equal(Object.keys(cache).length, 2);
    assert.deepEqual((await L.findAntitruncCacheEntry(cache, 'Preset P', entries)).sections, ['P节一', 'P节二']);
    assert.deepEqual((await L.findAntitruncCacheEntry(cache, 'Preset Q', entries)).sections, ['Q节一', 'Q节二']);
    // 来回切换仍各自命中。
    assert.deepEqual((await L.findAntitruncCacheEntry(cache, 'Preset P', entries)).sections, ['P节一', 'P节二']);
});

test('cache limits: at most 3 entries per preset with LRU eviction', () => {
    const cache = {};
    const layers = { A: 'structural' };
    const identifiers = ['main'];
    for (let index = 0; index < 4; index += 1) {
        L.writeAntitruncCacheEntry(cache, `p-${index}`, {
            sections: ['A', 'B'],
            layers,
            identifiers,
            presetName: 'Preset P',
            lastUsedAt: 100 + index,
        });
    }
    assert.deepEqual(Object.keys(cache).sort(), ['p-1', 'p-2', 'p-3']);

    // touch 最旧条目后写入新条目：被淘汰的是未 touch 的最旧项。
    assert.equal(L.touchAntitruncCacheEntry(cache, 'p-1', 500), true);
    L.writeAntitruncCacheEntry(cache, 'p-4', {
        sections: ['A', 'B'],
        layers,
        identifiers,
        presetName: 'Preset P',
        lastUsedAt: 600,
    });
    assert.deepEqual(Object.keys(cache).sort(), ['p-1', 'p-3', 'p-4']);
});

test('cache limits: global cap is 20 entries across presets', () => {
    const cache = {};
    const layers = { A: 'structural' };
    for (let index = 0; index < 21; index += 1) {
        L.writeAntitruncCacheEntry(cache, `g-${index}`, {
            sections: ['A', 'B'],
            layers,
            identifiers: ['main'],
            presetName: `Preset ${index}`,
            lastUsedAt: 1000 + index,
        });
    }
    const keys = Object.keys(cache);
    assert.equal(keys.length, 20);
    assert.equal(keys.includes('g-0'), false);
    assert.equal(keys.includes('g-20'), true);
});

test('cache limit defaults are exported and can be tightened for tests', () => {
    assert.equal(L.ANTITRUNC_CACHE_MAX_PER_PRESET, 3);
    assert.equal(L.ANTITRUNC_CACHE_MAX_GLOBAL, 20);
    const cache = {};
    const layers = { A: 'structural' };
    for (let index = 0; index < 3; index += 1) {
        L.writeAntitruncCacheEntry(cache, `t-${index}`, {
            sections: ['A', 'B'],
            layers,
            identifiers: ['main'],
            presetName: 'Tight',
            lastUsedAt: index,
        }, { maxPerPreset: 2, maxGlobal: 20 });
    }
    assert.deepEqual(Object.keys(cache).sort(), ['t-1', 't-2']);
});

test('merge runs guards on the idempotent same-name-key branch too (F6)', async () => {
    const already = JSON.stringify({
        keep: 'me',
        [L.ANTITRUNC_BODY_FLAG]: true,
        [L.ANTITRUNC_BODY_SECTIONS]: SECTIONS,
    });
    const cases = [
        // 幂等同名键分支同样检查合并后对象的放弃集字段（工具类已剥离，只剩 n/messages）。
        [{ ...JSON.parse(already), n: 2 }, 'antitrunc_guard_n'],
        [{ ...JSON.parse(already), n: '1' }, 'antitrunc_guard_n'],
        [{ ...JSON.parse(already), messages: [] }, 'antitrunc_guard_messages'],
        [{ ...JSON.parse(already), messages: 'nope' }, 'antitrunc_guard_messages'],
    ];
    for (const [parsed, reason] of cases) {
        const body = JSON.stringify(parsed);
        const merged = L.mergeAntitruncBody(body, SECTIONS);
        assert.equal(merged.ok, false, body);
        assert.equal(merged.skipped, true, body);
        assert.equal(merged.reason, reason, body);
        assert.equal(merged.body, body, body);
    }

    // 幂等分支守卫通过：原样放行，不重写用户格式。
    const clean = JSON.stringify({
        temperature: 0.9,
        [L.ANTITRUNC_BODY_FLAG]: true,
        [L.ANTITRUNC_BODY_SECTIONS]: SECTIONS,
    });
    const ok = L.mergeAntitruncBody(clean, SECTIONS);
    assert.equal(ok.ok, true);
    assert.equal(ok.body, clean);
});

// ===== custom_exclude_body 拼接 =====

test('appendExcludeKeys appends the six tool keys as a YAML array and keeps user lines', () => {
    const out = L.appendExcludeKeys('- stream_options\n- user_key', L.ANTITRUNC_EXCLUDE_KEYS);
    assert.equal(out.ok, true);
    assert.equal(out.body,
        '- stream_options\n- user_key\n- tools\n- tool_choice\n- response_format\n'
        + '- json_schema\n- functions\n- function_call');
});

test('appendExcludeKeys is idempotent and preserves an existing list verbatim', () => {
    const once = L.appendExcludeKeys('', L.ANTITRUNC_EXCLUDE_KEYS);
    const twice = L.appendExcludeKeys(once.body, L.ANTITRUNC_EXCLUDE_KEYS);
    assert.equal(twice.ok, true);
    assert.equal(twice.body, once.body);

    const withTrailing = L.appendExcludeKeys('- tools\n', L.ANTITRUNC_EXCLUDE_KEYS);
    assert.ok(withTrailing.body.startsWith('- tools\n'));
    assert.equal(withTrailing.body.split('\n').filter((line) => line === '- tools').length, 1);
});

test('appendExcludeKeys refuses a non-string body instead of overwriting it', () => {
    const out = L.appendExcludeKeys({ tools: true }, L.ANTITRUNC_EXCLUDE_KEYS);
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'antitrunc_exclude_body_invalid');
});

test('appendExcludeKeys leaves an unrecognized custom_exclude_body untouched', () => {
    const unsupported = [
        '["messages"]', // flow 写法
        '"messages"',
        '  - messages',
        '- >\n  tools',
        'messages',
        'tools: 1',
        '- tools: 1',
    ];
    for (const body of unsupported) {
        const out = L.appendExcludeKeys(body, L.ANTITRUNC_EXCLUDE_KEYS);
        assert.equal(out.ok, false, JSON.stringify(body));
        assert.equal(out.reason, 'antitrunc_exclude_body_unsupported', JSON.stringify(body));
        assert.equal(out.body, body, JSON.stringify(body));
    }
});

test('appendExcludeKeys accepts comments, blank lines, trailing whitespace, and CRLF', () => {
    const body = '# 我的排除项\r\n\r\n- stream_options  \r\n- user_key\r\n';
    const out = L.appendExcludeKeys(body, L.ANTITRUNC_EXCLUDE_KEYS);
    assert.equal(out.ok, true);
    assert.ok(out.body.startsWith(body));
    for (const key of L.ANTITRUNC_EXCLUDE_KEYS) {
        assert.equal(out.body.split(/\r?\n/).filter((line) => line === `- ${key}`).length, 1, key);
    }
    // 带注释与空行的清单再次追加是幂等的。
    assert.equal(L.appendExcludeKeys(out.body, L.ANTITRUNC_EXCLUDE_KEYS).body, out.body);
});

test('the cost hint describes a single model call', () => {
    assert.ok(L.ANTITRUNC_COST_HINT.includes('一次模型调用'));
    assert.equal(L.ANTITRUNC_COST_HINT.includes('两次'), false);
});
