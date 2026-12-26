'use strict';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let C;
let M;
let E;
let K;
let engine;

before(async () => {
    const url = (name) => pathToFileURL(path.join(__dirname, '..', 'ui', 'token', name)).href;
    C = await import(url('context-composer.mjs'));
    M = await import(url('model-assets.mjs'));
    E = await import(url('tokenizer-engine.mjs'));
    K = await import(url('count-cache.mjs'));
    const base = path.join(__dirname, '..', 'ui', 'token');
    engine = await E.loadTokenizerEngine({
        loadAsset: async (relative) => fs.readFileSync(path.join(base, relative)),
    });
});

after(() => {
    if (engine) engine.dispose();
});

function baseInput(overrides) {
    return {
        model: 'gpt-4o',
        chatId: 'chat-1',
        catalogRevision: 'catalog-1',
        components: [{ id: 'system', kind: 'system', text: 'hello world' }],
        messages: [
            { messageid: 0, text: '汉' },
            { messageid: 1, text: 'hidden', is_system: true },
        ],
        draft: '',
        recallReserve: 100,
        ...overrides,
    };
}

test('structure hashing is deterministic, key-order independent and recall-tag canonical', () => {
    const a = C.hashStructure({ b: 1, a: [1, { d: 2, c: 3 }] });
    const b = C.hashStructure({ a: [1, { c: 3, d: 2 }], b: 1 });
    assert.equal(a, b);
    assert.match(a, /^[0-9a-f]{16}$/);
    assert.notEqual(a, C.hashStructure({ b: 1, a: [1, { d: 2, c: 4 }] }));
    assert.equal(
        C.hashStructure({ text: '正文<!--apercus-recall-->' }),
        C.hashStructure({ text: '正文' }),
    );
    assert.equal(C.stableStringify({ b: 1, a: undefined, c: [1, undefined] }), '{"b":1,"c":[1,null]}');
});

test('composeContext outputs component breakdown, framing reserve, structure hash and rough overall accuracy', async () => {
    const composer = C.createContextComposer({ counter: engine });
    const result = await composer.compose(baseInput());
    assert.equal(result.ok, true);
    assert.equal(result.model, 'gpt-4o');
    assert.equal(result.source, 'local');
    assert.deepEqual(result.tokenizer, M.LOCAL_TOKENIZER);
    assert.equal(result.accuracy, 'rough'); // full Chat Completions request lacks wrapper
    assert.match(result.structureHash, /^[0-9a-f]{16}$/);

    assert.equal(result.components.length, 1);
    assert.equal(result.components[0].id, 'system');
    assert.equal(result.components[0].kind, 'system');
    assert.equal(result.components[0].tokens, 2);
    assert.equal(result.components[0].accuracy, 'exact');
    assert.match(result.components[0].structureHash, /^[0-9a-f]{16}$/);

    assert.deepEqual(result.history, { tokens: 1, messageCount: 1, accuracy: 'exact' });
    assert.deepEqual(result.draft, { tokens: 512, reserved: true, accuracy: 'rough' });
    assert.equal(result.recallReserve, 100);
    assert.deepEqual(result.framing, {
        base: 3,
        perMessage: 4,
        messageCount: 2,
        tokens: 11, // 3 + 4 * (1 fixed component + 1 visible message)
        accuracy: 'rough',
    });
    assert.deepEqual(result.breakdown, {
        fixedTokens: 2,
        historyTokens: 1,
        recallReserve: 100,
        draftTokens: 512,
        framingTokens: 11,
        totalTokens: 626,
    });
    assert.deepEqual(result.componentAccuracy, {
        fixedTokens: 'exact',
        historyTokens: 'exact',
        draftTokens: 'rough',
    });
    assert.equal(Object.isFrozen(result.breakdown), false);
});

test('unknown models are rough previews; non-empty draft and framing overrides are counted', async () => {
    const composer = C.createContextComposer({ counter: engine });
    const unknown = await composer.compose(baseInput({ model: 'unknown-model' }));
    assert.equal(unknown.ok, true);
    assert.equal(unknown.components[0].accuracy, 'rough');
    assert.equal(unknown.history.accuracy, 'rough');
    assert.equal(unknown.accuracy, 'rough');
    assert.equal(unknown.components[0].tokens, 2);

    const withDraft = await composer.compose(baseInput({
        draft: 'hello world',
        framing: { base: 1, perMessage: 2 },
    }));
    assert.equal(withDraft.draft.reserved, false);
    assert.equal(withDraft.draft.tokens, 2);
    assert.equal(withDraft.draft.accuracy, 'exact');
    assert.equal(withDraft.recallReserve, 100);
    // 1 component + 1 visible message + 1 non-empty draft
    assert.equal(withDraft.framing.messageCount, 3);
    assert.equal(withDraft.framing.tokens, 1 + 2 * 3);
    assert.equal(withDraft.breakdown.totalTokens, 2 + 1 + 100 + 2 + 7);

    const emptyTextDraft = await composer.compose(baseInput({ draft: [''] }));
    assert.equal(emptyTextDraft.draft.reserved, false);
    assert.equal(emptyTextDraft.draft.tokens, 0);
    assert.equal(emptyTextDraft.framing.messageCount, 2);
});

test('context composer reuses the shared cache and clears it on chat, model or catalog change', async () => {
    const cache = K.createMessageCountCache();
    let calls = 0;
    const textsSeen = [];
    const counter = {
        tokenizer: M.LOCAL_TOKENIZER,
        countTexts: async (texts) => {
            calls += 1;
            textsSeen.push(texts.length);
            return engine.countTexts(texts);
        },
    };
    const composer = C.createContextComposer({ counter, cache });
    const input = baseInput({
        components: [
            { id: 'system', kind: 'system', text: 'hello world' },
            { id: 'world', kind: 'world', text: 'a' },
        ],
        messages: [
            { messageid: 0, text: '汉' },
            { messageid: 1, text: 'hello world' },
        ],
        draft: 'hello world',
    });

    const first = await composer.compose(input);
    assert.equal(first.ok, true);
    assert.equal(calls, 1);
    assert.deepEqual(textsSeen[0], 3); // unique canonical texts: hello world, a, 汉
    assert.equal(cache.size, 5); // 2 components + 2 messages + 1 draft
    assert.equal(first.breakdown.fixedTokens, 3);
    assert.equal(first.breakdown.historyTokens, 3);
    assert.equal(first.breakdown.draftTokens, 2);

    const second = await composer.compose(input);
    assert.equal(second.ok, true);
    assert.equal(calls, 1); // all hits
    assert.equal(cache.size, 5);
    assert.equal(second.structureHash, first.structureHash);

    // Text change computes only the new text.
    const changed = await composer.compose(baseInput({
        ...input,
        components: [
            { id: 'system', kind: 'system', text: 'hello world' },
            { id: 'world', kind: 'world', text: 'hello' },
        ],
    }));
    assert.equal(changed.ok, true);
    assert.equal(calls, 2);
    assert.equal(textsSeen[1], 1); // 'hello'
    assert.notEqual(changed.structureHash, first.structureHash);

    // Chat change clears the whole cache.
    await composer.compose(baseInput({ ...input, chatId: 'chat-2' }));
    assert.equal(calls, 3);
    assert.equal(cache.size, 5);

    // Catalog change clears the whole cache.
    await composer.compose(baseInput({ ...input, chatId: 'chat-2', catalogRevision: 'catalog-2' }));
    assert.equal(calls, 4);
    assert.equal(cache.size, 5);

    // Model change clears the whole cache and recalculates rough accuracy.
    const unknown = await composer.compose(baseInput({
        ...input,
        chatId: 'chat-2',
        catalogRevision: 'catalog-2',
        model: 'unknown-model',
    }));
    assert.equal(unknown.ok, true);
    assert.equal(calls, 5);
    assert.equal(unknown.components[0].accuracy, 'rough');
    assert.equal(cache.size, 5);

    composer.clearCache();
    assert.equal(cache.size, 0);
});

test('context composer rejects invalid inputs and fails closed on tokenizer errors', async () => {
    const composer = C.createContextComposer({ counter: engine });
    for (const [input, reason] of [
        [null, 'input_invalid'],
        [baseInput({ model: '' }), 'model_unavailable'],
        [baseInput({ chatId: 5 }), 'chat_id_invalid'],
        [baseInput({ catalogRevision: '' }), 'catalog_revision_invalid'],
        [baseInput({ components: 'x' }), 'components_invalid'],
        [baseInput({ components: [{ id: '', kind: 'system', text: 'x' }] }), 'component_0_invalid'],
        [baseInput({ components: [
            { id: 'a', kind: 'system', text: 'x' },
            { id: 'a', kind: 'system', text: 'y' },
        ] }), 'component_duplicate'],
        [baseInput({ messages: [{ messageid: 0, text: 5 }] }), 'messages_invalid'],
        [baseInput({ recallReserve: -1 }), 'recallReserve_invalid'],
        [baseInput({ draft: { text: 'x' } }), 'draft_invalid'],
        [baseInput({ framing: { base: -1 } }), 'framing_invalid'],
        [baseInput({ framing: { extra: 1 } }), 'framing_invalid'],
    ]) {
        const result = await composer.compose(input);
        assert.deepEqual(result, { ok: false, reason }, JSON.stringify(input));
    }

    const zero = C.createContextComposer({
        counter: { tokenizer: M.LOCAL_TOKENIZER, countTexts: async (texts) => texts.map(() => 0) },
    });
    assert.deepEqual(
        await zero.compose(baseInput()),
        { ok: false, reason: 'token_count_invalid' },
    );

    const broken = C.createContextComposer({
        counter: { tokenizer: M.LOCAL_TOKENIZER, countTexts: async () => ({ ok: false, reason: 'tokenizer_unavailable' }) },
    });
    assert.deepEqual(
        await broken.compose(baseInput()),
        { ok: false, reason: 'tokenizer_unavailable' },
    );

    assert.throws(() => C.createContextComposer({
        tokenizer: { id: 'other', family: 'other', encoding: 'other', version: '1' },
    }), TypeError);
});
