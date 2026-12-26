'use strict';

// 协议翻译层 P0 单测：SSE 解析/边界、请求字段校验、上游请求构造、
// 非流式响应映射（含 usage/cache/失败体）与流式状态机（含分块边界与终态）。

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    createSseParser,
    formatSseEvent,
    parseJsonData,
} = require('../server/relay/sse.js');

const {
    FACES,
    validateChatRequest,
    buildUpstreamBody,
    translateNonStreamResponse,
    createStreamStateMachine,
} = require('../server/relay/adapters.js');

// ---------------------------------------------------------------------------
// SSE 解析器与格式化
// ---------------------------------------------------------------------------

test('FACES is frozen and contains only anthropic and responses', () => {
    assert.deepEqual([...FACES], ['anthropic', 'responses']);
    assert.equal(Object.isFrozen(FACES), true);
});

test('sse parser handles comments, event field, multi-line data and CRLF', () => {
    const events = [];
    const parser = createSseParser((event) => events.push(event));
    parser.push(': keep-alive\r\n');
    parser.push('event: message_start\r\n');
    parser.push('data: line one\r\n');
    parser.push('data: line two\r\n');
    parser.push('\r\n');
    assert.deepEqual(events, [
        { event: 'message_start', data: 'line one\nline two' },
    ]);
});

test('sse parser handles UTF-8 split across Buffer chunks byte by byte', () => {
    const events = [];
    const parser = createSseParser((event) => events.push(event));
    const raw = Buffer.from('data: 你好😀世界\n\n', 'utf8');
    for (const byte of raw) {
        parser.push(Buffer.from([byte]));
    }
    parser.end();
    assert.deepEqual(events, [{ event: null, data: '你好😀世界' }]);
});

test('sse parser fails closed on invalid UTF-8 and incomplete trailing sequences', () => {
    const events = [];
    const errors = [];
    const parser = createSseParser((event) => events.push(event), {
        onError: (error) => errors.push(error),
    });
    parser.push('data: ok\n\n');
    parser.push(Buffer.from([0xff]));
    parser.push('data: after\n\n');
    parser.end();
    assert.deepEqual(events, [{ event: null, data: 'ok' }]);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].message, 'invalid_utf8');

    const events2 = [];
    const errors2 = [];
    const parser2 = createSseParser((event) => events2.push(event), {
        onError: (error) => errors2.push(error),
    });
    parser2.push(Buffer.concat([Buffer.from('data: x'), Buffer.from([0xe4])]));
    parser2.end();
    assert.equal(events2.length, 0);
    assert.equal(errors2.length, 1);
    assert.equal(errors2[0].message, 'invalid_utf8');
});

test('sse parser handles CRLF and newline split across pushes', () => {
    const events = [];
    const parser = createSseParser((event) => events.push(event));
    parser.push('event: a\r');
    parser.push('\ndata: first\r');
    parser.push('\ndata: second\r\n\r');
    parser.push('\n');
    assert.deepEqual(events, [
        { event: 'a', data: 'first\nsecond' },
    ]);
});

test('sse parser dispatches multiple events per chunk and ignores comment-only blocks', () => {
    const events = [];
    const parser = createSseParser((event) => events.push(event));
    parser.push(': only comment\n\n');
    parser.push('data: {"a":1}\n\n');
    parser.push('event: second\ndata: {"b":2}\n\n');
    assert.deepEqual(events, [
        { event: null, data: '{"a":1}' },
        { event: 'second', data: '{"b":2}' },
    ]);
});

test('sse parser does not dispatch unterminated trailing event on end', () => {
    const events = [];
    const parser = createSseParser((event) => events.push(event));
    parser.push('data: complete\n\n');
    parser.push('data: unfinished\n');
    parser.end();
    assert.deepEqual(events, [{ event: null, data: 'complete' }]);
});

test('sse parser enforces maxEventBytes, calls onError once and stops dispatching', () => {
    const events = [];
    const errors = [];
    const parser = createSseParser(
        (event) => events.push(event),
        {
            maxEventBytes: 16,
            onError: (error) => errors.push(error),
        },
    );
    parser.push('data: ok\n\n');
    parser.push('data: 12345678901234567890\n\n');
    parser.push('data: after\n\n');
    parser.end();
    assert.deepEqual(events, [{ event: null, data: 'ok' }]);
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof Error);
    assert.equal(errors[0].message, 'event_too_large');
});

test('sse parser bounds pending event spread over multiple lines', () => {
    const events = [];
    const errors = [];
    const parser = createSseParser(
        (event) => events.push(event),
        { maxEventBytes: 12, onError: (error) => errors.push(error) },
    );
    parser.push('data: 12345\ndata: 67890\n\n');
    assert.equal(events.length, 0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].message, 'event_too_large');
});

test('sse parser ignores unknown fields and handles data without colon', () => {
    const events = [];
    const parser = createSseParser((event) => events.push(event));
    parser.push('id: 7\nretry: 1000\ndata\ndata:  x\n\n');
    // SSE 只剥离冒号后的一个前导空格，因此第二个 data 保留一个空格。
    assert.deepEqual(events, [{ event: null, data: '\n x' }]);
});

test('sse parser ignores event-only blocks such as keepalive pings', () => {
    const events = [];
    const parser = createSseParser((event) => events.push(event));
    parser.push('event: ping\n\n');
    parser.push('event: ping\ndata: {"type":"ping"}\n\n');
    parser.push(': keepalive\n\n');
    parser.push('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    parser.end();
    assert.deepEqual(events, [
        { event: 'ping', data: '{"type":"ping"}' },
        { event: 'message_stop', data: '{"type":"message_stop"}' },
    ]);
});

test('sse parser strips stream-leading BOM and data payload BOM per gateway contract', () => {
    const events = [];
    const parser = createSseParser((event) => events.push(event));
    const bom = String.fromCharCode(0xFEFF);
    parser.push(`${bom}event: message_start\n`);
    parser.push(`data: ${bom}{"type":"message_start"}\n\n`);
    parser.push(`data:${bom}{"type":"message_stop"}\n\n`);
    parser.end();
    assert.deepEqual(events, [
        { event: 'message_start', data: '{"type":"message_start"}' },
        { event: null, data: '{"type":"message_stop"}' },
    ]);
});

test('formatSseEvent formats event and JSON/string payloads', () => {
    assert.equal(
        formatSseEvent({ event: 'ping', data: { type: 'ping' } }),
        'event: ping\ndata: {"type":"ping"}\n\n',
    );
    assert.equal(
        formatSseEvent({ data: { a: 1 } }),
        'data: {"a":1}\n\n',
    );
    assert.equal(
        formatSseEvent({ event: 'second', data: 'plain' }),
        'event: second\ndata: plain\n\n',
    );
    const multi = formatSseEvent({ event: 'x', data: 'a\nb' });
    const events = [];
    const parser = createSseParser((event) => events.push(event));
    parser.push(multi);
    assert.deepEqual(events, [{ event: 'x', data: 'a\nb' }]);
});

test('formatSseEvent rejects non-object input and invalid event names', () => {
    assert.throws(() => formatSseEvent(null), TypeError);
    assert.throws(() => formatSseEvent({ event: 'a\nb', data: 'x' }), TypeError);
    assert.throws(() => formatSseEvent({ data: undefined }), TypeError);
});

test('parseJsonData parses valid JSON and fail-closes on invalid data', () => {
    assert.deepEqual(parseJsonData('{"a":1}'), { ok: true, value: { a: 1 } });
    assert.deepEqual(parseJsonData('[1,2]'), { ok: true, value: [1, 2] });
    assert.deepEqual(parseJsonData('not json'), { ok: false });
    assert.deepEqual(parseJsonData(''), { ok: false });
    assert.deepEqual(parseJsonData(null), { ok: false });
    assert.deepEqual(parseJsonData({ a: 1 }), { ok: false });
});

// ---------------------------------------------------------------------------
// 请求校验
// ---------------------------------------------------------------------------

function baseBody(overrides) {
    return {
        model: 'claude-sonnet',
        messages: [
            { role: 'system', content: 'S1' },
            { role: 'developer', content: [{ type: 'text', text: 'S2' }] },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
        ],
        max_tokens: 128,
        stream: true,
        ...overrides,
    };
}

test('validateChatRequest accepts a valid anthropic request and normalizes fields', () => {
    const input = baseBody({
        messages: [
            { role: 'system', content: 'S1' },
            { role: 'developer', content: [{ type: 'text', text: 'S2' }] },
            { role: 'user', content: 'u1' },
            { role: 'user', content: [{ type: 'text', text: 'u2' }] },
            { role: 'assistant', content: 'a1' },
        ],
        temperature: 0.5,
        top_p: 0.9,
        stop: 'END',
        presence_penalty: 0,
        frequency_penalty: 0,
        logit_bias: {},
        n: 1,
        seed: null,
        reasoning_effort: null,
        verbosity: '',
        tools: [],
        tool_choice: null,
        response_format: null,
        logprobs: false,
        top_logprobs: null,
        top_k: null,
        max_completion_tokens: null,
    });
    const snapshot = JSON.parse(JSON.stringify(input));
    const result = validateChatRequest('anthropic', input);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, {
        model: 'claude-sonnet',
        messages: [
            { role: 'user', content: 'u1' },
            { role: 'user', content: 'u2' },
            { role: 'assistant', content: 'a1' },
        ],
        stream: true,
        max_tokens: 128,
        temperature: 0.5,
        top_p: 0.9,
        stop: ['END'],
        system: 'S1\n\nS2',
    });
    assert.deepEqual(input, snapshot, 'input must not be mutated');
});

test('validateChatRequest defaults stream=false and omits empty/default fields', () => {
    const result = validateChatRequest('responses', {
        model: 'gpt-x',
        messages: [{ role: 'user', content: [{ type: 'text', text: '' }] }],
        max_tokens: 1,
        presence_penalty: null,
        frequency_penalty: null,
        logit_bias: null,
        stop: [],
        n: undefined,
        logprobs: false,
        tools: [],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, {
        model: 'gpt-x',
        messages: [{ role: 'user', content: '' }],
        stream: false,
        max_tokens: 1,
    });
});

test('validateChatRequest rejects unknown top-level and message fields', () => {
    let result = validateChatRequest('anthropic', baseBody({ custom_include_body: { x: 1 } }));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'unsupported_field');
    assert.equal(result.field, 'custom_include_body');

    result = validateChatRequest('anthropic', baseBody({
        messages: [{ role: 'user', content: 'hi', tool_calls: [] }, { role: 'assistant', content: 'x' }],
    }));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'unsupported_field');
    assert.equal(result.field, 'messages[0].tool_calls');
});

test('validateChatRequest rejects unsupported semantic top-level fields explicitly', () => {
    const cases = [
        ['seed', { seed: 0 }],
        ['seed', { seed: 42 }],
        ['reasoning_effort', { reasoning_effort: 'high' }],
        ['verbosity', { verbosity: 'low' }],
        ['top_k', { top_k: 5 }],
        ['top_k', { top_k: 0 }],
        ['max_completion_tokens', { max_completion_tokens: 100 }],
        ['presence_penalty', { presence_penalty: 0.5 }],
        ['frequency_penalty', { frequency_penalty: -1 }],
        ['logit_bias', { logit_bias: { 50256: -100 } }],
        ['logprobs', { logprobs: true }],
        ['top_logprobs', { top_logprobs: 3 }],
        ['tools', { tools: [{ type: 'function', function: { name: 'x' } }] }],
        ['tool_choice', { tool_choice: 'auto' }],
        ['response_format', { response_format: { type: 'json_object' } }],
        ['n', { n: 2 }],
    ];
    for (const [field, overrides] of cases) {
        const result = validateChatRequest('anthropic', baseBody(overrides));
        assert.equal(result.ok, false, `expected ${field} to fail`);
        assert.equal(result.code, 'unsupported_field', `unexpected code for ${field}`);
        assert.equal(result.field, field);
        assert.equal(typeof result.message, 'string');
        assert.ok(result.message.length > 0);
    }
});

test('validateChatRequest rejects unsupported parts, roles and tool stops', () => {
    const cases = [
        [
            'image part',
            { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x' } }] }] },
            'unsupported_field',
            'messages[0].content[0].type',
        ],
        [
            'audio part',
            { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'x' } }] }] },
            'unsupported_field',
            'messages[0].content[0].type',
        ],
        [
            'text part extra key',
            { messages: [{ role: 'user', content: [{ type: 'text', text: 'x', cache_control: {} }] }] },
            'unsupported_field',
            'messages[0].content[0].cache_control',
        ],
        [
            'tool role',
            { messages: [{ role: 'user', content: 'u' }, { role: 'tool', content: 'r' }] },
            'unsupported_field',
            'messages[1].role',
        ],
        [
            'responses stop string',
            { stop: 'END' },
            'unsupported_field',
            'stop',
        ],
        [
            'responses stop array',
            { stop: ['END'] },
            'unsupported_field',
            'stop',
        ],
    ];
    for (const [name, overrides, code, field] of cases) {
        const face = name.startsWith('responses') ? 'responses' : 'anthropic';
        const result = validateChatRequest(face, baseBody(overrides));
        assert.equal(result.ok, false, name);
        assert.equal(result.code, code, name);
        assert.equal(result.field, field, name);
    }
});

test('validateChatRequest rejects structural and range violations', () => {
    const invalidCases = [
        ['unsupported face', 'chat', baseBody()],
        ['null body', 'anthropic', null],
        ['array body', 'anthropic', []],
        ['missing model', 'anthropic', baseBody({ model: undefined })],
        ['empty model', 'anthropic', baseBody({ model: '' })],
        ['long model', 'anthropic', baseBody({ model: 'm'.repeat(513) })],
        ['missing messages', 'anthropic', baseBody({ messages: undefined })],
        ['empty messages', 'anthropic', baseBody({ messages: [] })],
        ['only system messages', 'anthropic', baseBody({ messages: [{ role: 'system', content: 's' }] })],
        ['system after user', 'anthropic', baseBody({
            messages: [
                { role: 'user', content: 'u' },
                { role: 'system', content: 'late' },
            ],
        })],
        ['bad role', 'anthropic', baseBody({ messages: [{ role: 'wizard', content: 'x' }] })],
        ['missing max_tokens', 'anthropic', baseBody({ max_tokens: undefined })],
        ['zero max_tokens', 'anthropic', baseBody({ max_tokens: 0 })],
        ['fraction max_tokens', 'anthropic', baseBody({ max_tokens: 1.5 })],
        ['string max_tokens', 'anthropic', baseBody({ max_tokens: '10' })],
        ['non-boolean stream', 'anthropic', baseBody({ stream: 'true' })],
        ['anthropic temperature > 1', 'anthropic', baseBody({ temperature: 1.01 })],
        ['negative temperature', 'anthropic', baseBody({ temperature: -0.1 })],
        ['nan temperature', 'anthropic', baseBody({ temperature: Number.NaN })],
        ['responses temperature > 2', 'responses', baseBody({ temperature: 2.01 })],
        ['top_p > 1', 'anthropic', baseBody({ top_p: 1.01 })],
        ['top_p < 0', 'anthropic', baseBody({ top_p: -0.01 })],
        ['n zero', 'anthropic', baseBody({ n: 0 })],
        ['n fraction', 'anthropic', baseBody({ n: 1.5 })],
        ['n null', 'anthropic', baseBody({ n: null })],
        ['responses n null', 'responses', baseBody({ n: null })],
        ['anthropic too many stops', 'anthropic', baseBody({ stop: ['a', 'b', 'c', 'd', 'e'] })],
        ['anthropic empty stop item', 'anthropic', baseBody({ stop: [''] })],
        ['anthropic non-string stop item', 'anthropic', baseBody({ stop: [1] })],
        ['anthropic stop wrong type', 'anthropic', baseBody({ stop: 5 })],
        ['responses stop wrong type', 'responses', baseBody({ stop: 5 })],
        ['content wrong type', 'anthropic', baseBody({ messages: [{ role: 'user', content: 5 }] })],
        ['message not object', 'anthropic', baseBody({ messages: ['hi'] })],
        ['text part text not string', 'anthropic', baseBody({
            messages: [{ role: 'user', content: [{ type: 'text', text: 1 }] }],
        })],
        ['oversized message text', 'anthropic', baseBody({
            messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024 + 1) }],
        })],
    ];
    for (const [name, face, body] of invalidCases) {
        const result = validateChatRequest(face, body);
        assert.equal(result.ok, false, name);
        assert.equal(result.code, 'invalid_request', name);
        assert.equal(typeof result.message, 'string', name);
        assert.ok(result.message.length > 0, name);
    }
});

test('validateChatRequest boundary values: anthropic temp 1, responses temp 2, top_p 1, n 1', () => {
    assert.equal(validateChatRequest('anthropic', baseBody({ temperature: 1 })).ok, true);
    assert.equal(validateChatRequest('responses', baseBody({ temperature: 2 })).ok, true);
    assert.equal(validateChatRequest('responses', baseBody({ temperature: 1.5 })).ok, true);
    assert.equal(validateChatRequest('anthropic', baseBody({ top_p: 1 })).ok, true);
    const nOne = validateChatRequest('anthropic', baseBody({ n: 1 }));
    assert.equal(nOne.ok, true);
    assert.equal('n' in nOne.value, false);
    const stopEmpty = validateChatRequest('anthropic', baseBody({ stop: '' }));
    assert.equal(stopEmpty.ok, true);
    assert.equal('stop' in stopEmpty.value, false);
    const stopArray = validateChatRequest('anthropic', baseBody({ stop: ['a', 'b', 'c', 'd'] }));
    assert.equal(stopArray.ok, true);
    assert.deepEqual(stopArray.value.stop, ['a', 'b', 'c', 'd']);
});

// ---------------------------------------------------------------------------
// 上游请求构造
// ---------------------------------------------------------------------------

test('buildUpstreamBody anthropic maps system, merges adjacent roles and optional fields', () => {
    const validated = validateChatRequest('anthropic', {
        model: 'claude-sonnet',
        messages: [
            { role: 'system', content: 'S1' },
            { role: 'developer', content: 'S2' },
            { role: 'user', content: 'u1' },
            { role: 'user', content: 'u2' },
            { role: 'assistant', content: 'a1' },
            { role: 'assistant', content: 'a2' },
        ],
        max_tokens: 256,
        stream: true,
        temperature: 0.2,
        top_p: 0.8,
        stop: ['END', 'STOP'],
    });
    assert.equal(validated.ok, true);
    const body = buildUpstreamBody('anthropic', validated.value);
    assert.deepEqual(body, {
        model: 'claude-sonnet',
        max_tokens: 256,
        messages: [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'u1' },
                    { type: 'text', text: 'u2' },
                ],
            },
            {
                role: 'assistant',
                content: [
                    { type: 'text', text: 'a1' },
                    { type: 'text', text: 'a2' },
                ],
            },
        ],
        system: 'S1\n\nS2',
        temperature: 0.2,
        top_p: 0.8,
        stop_sequences: ['END', 'STOP'],
        stream: true,
    });
});

test('buildUpstreamBody anthropic omits unset optional fields', () => {
    const validated = validateChatRequest('anthropic', {
        model: 'claude-sonnet',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 10,
    });
    assert.equal(validated.ok, true);
    const body = buildUpstreamBody('anthropic', validated.value);
    assert.deepEqual(body, {
        model: 'claude-sonnet',
        max_tokens: 10,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
    });
});

test('buildUpstreamBody responses maps instructions, input text blocks, limits and store:false', () => {
    const validated = validateChatRequest('responses', {
        model: 'gpt-x',
        messages: [
            { role: 'system', content: 'S1' },
            { role: 'developer', content: 'S2' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'user', content: 'u2' },
        ],
        max_tokens: 512,
        stream: true,
        temperature: 1.2,
        top_p: 0.95,
    });
    assert.equal(validated.ok, true);
    const body = buildUpstreamBody('responses', validated.value);
    assert.deepEqual(body, {
        model: 'gpt-x',
        input: [
            { role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
            { role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
            { role: 'user', content: [{ type: 'input_text', text: 'u2' }] },
        ],
        instructions: 'S1\n\nS2',
        max_output_tokens: 512,
        stream: true,
        store: false,
        temperature: 1.2,
        top_p: 0.95,
    });
    for (const forbidden of ['previous_response_id', 'conversation', 'background', 'stream_options', 'stop']) {
        assert.equal(forbidden in body, false);
    }
});

test('buildUpstreamBody responses rejects non-empty stop and unknown faces', () => {
    const normalized = {
        model: 'gpt-x',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
        max_tokens: 10,
        stop: ['END'],
    };
    assert.throws(() => buildUpstreamBody('responses', normalized), TypeError);
    assert.throws(() => buildUpstreamBody('chat', normalized), TypeError);
});

// ---------------------------------------------------------------------------
// 非流式响应翻译
// ---------------------------------------------------------------------------

test('anthropic non-stream response maps text blocks, finish reason and usage with cache tokens', () => {
    const payload = {
        id: 'msg_123',
        type: 'message',
        role: 'assistant',
        model: 'claude-x',
        content: [
            { type: 'text', text: 'Hel' },
            { type: 'text', text: 'lo' },
        ],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_creation_input_tokens: 2,
            cache_read_input_tokens: 3,
        },
    };
    assert.deepEqual(translateNonStreamResponse('anthropic', payload, 'fallback'), {
        ok: true,
        value: {
            id: 'msg_123',
            object: 'chat.completion',
            created: 0,
            model: 'claude-x',
            choices: [
                {
                    index: 0,
                    message: { role: 'assistant', content: 'Hello' },
                    finish_reason: 'stop',
                },
            ],
            usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
        },
    });
});

test('anthropic non-stream response maps stop reasons and fallback metadata', () => {
    const make = (stopReason, overrides) => ({
        id: 'msg_1',
        model: 'claude-x',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: stopReason,
        ...overrides,
    });
    assert.equal(
        translateNonStreamResponse('anthropic', make('stop_sequence'), 'fb').value.choices[0].finish_reason,
        'stop',
    );
    assert.equal(
        translateNonStreamResponse('anthropic', make('max_tokens'), 'fb').value.choices[0].finish_reason,
        'length',
    );
    assert.equal(
        translateNonStreamResponse('anthropic', make('model_context_window_exceeded'), 'fb').value.choices[0].finish_reason,
        'length',
    );
    assert.equal(
        translateNonStreamResponse('anthropic', make('refusal'), 'fb').value.choices[0].finish_reason,
        'content_filter',
    );

    const fallback = translateNonStreamResponse('anthropic', {
        content: [],
        stop_reason: 'end_turn',
        created_at: 1700000000,
    }, 'fallback-model');
    assert.equal(fallback.ok, true);
    assert.equal(fallback.value.id, 'chatcmpl-relay');
    assert.equal(fallback.value.model, 'fallback-model');
    assert.equal(fallback.value.created, 1700000000);
    assert.equal(fallback.value.choices[0].message.content, '');
    assert.equal('usage' in fallback.value, false);
});

test('anthropic non-stream response fails closed on invalid states and bad usage', () => {
    const good = {
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 2 },
    };
    const failures = [
        ['pause_turn', { ...good, stop_reason: 'pause_turn' }],
        ['tool_use stop', { ...good, stop_reason: 'tool_use' }],
        ['unknown stop', { ...good, stop_reason: 'mystery' }],
        ['missing stop', { content: good.content }],
        ['null stop', { ...good, stop_reason: null }],
        ['empty stop', { ...good, stop_reason: '' }],
        ['thinking block', { ...good, content: [{ type: 'thinking', thinking: 'x' }] }],
        ['tool_use block', { ...good, content: [{ type: 'tool_use', id: 't', name: 'n', input: {} }] }],
        ['text not string', { ...good, content: [{ type: 'text', text: 5 }] }],
        ['content missing', { stop_reason: 'end_turn' }],
        ['error object', { ...good, error: { type: 'overloaded_error', message: 'x' } }],
        ['error type', { type: 'error', error: { message: 'x' } }],
        ['usage negative input', { ...good, usage: { input_tokens: -1, output_tokens: 1 } }],
        ['usage fraction output', { ...good, usage: { input_tokens: 1, output_tokens: 1.5 } }],
        ['usage missing output', { ...good, usage: { input_tokens: 1 } }],
        ['usage bad cache', { ...good, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: -2 } }],
        ['usage wrong type', { ...good, usage: 'bad' }],
    ];
    for (const [name, payload] of failures) {
        const result = translateNonStreamResponse('anthropic', payload, 'fb');
        assert.equal(result.ok, false, name);
        assert.equal(typeof result.reason, 'string', name);
    }
});

test('responses non-stream response maps message output, usage details and fallbacks', () => {
    const payload = {
        id: 'resp_1',
        object: 'response',
        model: 'gpt-x',
        created_at: 1700000100,
        status: 'completed',
        output: [
            {
                type: 'message',
                role: 'assistant',
                content: [
                    { type: 'output_text', text: 'Hi ' },
                    { type: 'output_text', text: 'there' },
                ],
            },
        ],
        usage: {
            input_tokens: 12,
            output_tokens: 7,
            total_tokens: 19,
            input_tokens_details: { cached_tokens: 4 },
            output_tokens_details: { reasoning_tokens: 2 },
        },
    };
    assert.deepEqual(translateNonStreamResponse('responses', payload, 'fallback'), {
        ok: true,
        value: {
            id: 'resp_1',
            object: 'chat.completion',
            created: 1700000100,
            model: 'gpt-x',
            choices: [
                {
                    index: 0,
                    message: { role: 'assistant', content: 'Hi there' },
                    finish_reason: 'stop',
                },
            ],
            usage: {
                prompt_tokens: 12,
                completion_tokens: 7,
                total_tokens: 19,
                prompt_tokens_details: { cached_tokens: 4 },
                output_tokens_details: { reasoning_tokens: 2 },
            },
        },
    });
});

test('responses non-stream response handles empty output, missing total and incomplete reasons', () => {
    const empty = translateNonStreamResponse('responses', {
        status: 'completed',
        output: [],
        created: 123,
    }, 'fb-model');
    assert.equal(empty.ok, true);
    assert.equal(empty.value.choices[0].message.content, '');
    assert.equal(empty.value.choices[0].finish_reason, 'stop');
    assert.equal(empty.value.created, 123);
    assert.equal(empty.value.model, 'fb-model');
    assert.equal(empty.value.id, 'chatcmpl-relay');

    const incomplete = translateNonStreamResponse('responses', {
        id: 'resp_i',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }],
        usage: { input_tokens: 3, output_tokens: 4 },
    }, 'fb');
    assert.equal(incomplete.ok, true);
    assert.equal(incomplete.value.choices[0].finish_reason, 'length');
    assert.equal(incomplete.value.choices[0].message.content, 'partial');
    assert.deepEqual(incomplete.value.usage, {
        prompt_tokens: 3,
        completion_tokens: 4,
        total_tokens: 7,
    });

    const filtered = translateNonStreamResponse('responses', {
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
        output: [],
    }, 'fb');
    assert.equal(filtered.ok, true);
    assert.equal(filtered.value.choices[0].finish_reason, 'content_filter');
});

test('responses non-stream response fails closed on failed/unknown/error and malformed output', () => {
    const good = {
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 1, output_tokens: 2 },
    };
    const failures = [
        ['failed status', { ...good, status: 'failed' }],
        ['cancelled status', { ...good, status: 'cancelled' }],
        ['missing status', { output: good.output }],
        ['unknown status', { ...good, status: 'weird' }],
        ['error nonempty with completed', { ...good, error: { code: 'x', message: 'y' } }],
        ['missing output', { status: 'completed' }],
        ['output not array', { ...good, output: {} }],
        ['unknown item type', { ...good, output: [{ type: 'function_call' }] }],
        ['reasoning item', { ...good, output: [{ type: 'reasoning', summary: [] }] }],
        ['unknown content type', { ...good, output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }],
        ['plain text content type', { ...good, output: [{ type: 'message', content: [{ type: 'text', text: 'x' }] }] }],
        ['content not array', { ...good, output: [{ type: 'message', content: 'x' }] }],
        ['text not string', { ...good, output: [{ type: 'message', content: [{ type: 'output_text', text: 1 }] }] }],
        ['incomplete missing details', { ...good, status: 'incomplete' }],
        ['incomplete unknown reason', { ...good, status: 'incomplete', incomplete_details: { reason: 'other' } }],
        ['usage input negative', { ...good, usage: { input_tokens: -1, output_tokens: 2 } }],
        ['usage missing output', { ...good, usage: { input_tokens: 1 } }],
        ['usage bad total', { ...good, usage: { input_tokens: 1, output_tokens: 2, total_tokens: -1 } }],
        ['usage bad input details', { ...good, usage: { input_tokens: 1, output_tokens: 2, input_tokens_details: 'x' } }],
        ['usage bad cached', { ...good, usage: { input_tokens: 1, output_tokens: 2, input_tokens_details: { cached_tokens: -1 } } }],
        ['usage bad reasoning', { ...good, usage: { input_tokens: 1, output_tokens: 2, output_tokens_details: { reasoning_tokens: 1.2 } } }],
    ];
    for (const [name, payload] of failures) {
        const result = translateNonStreamResponse('responses', payload, 'fb');
        assert.equal(result.ok, false, name);
        assert.equal(typeof result.reason, 'string', name);
    }
    assert.equal(translateNonStreamResponse('chat', good, 'fb').ok, false);
    assert.equal(translateNonStreamResponse('responses', null, 'fb').ok, false);
});

// ---------------------------------------------------------------------------
// 流式状态机
// ---------------------------------------------------------------------------

function feedRawThroughParser(machine, rawChunks) {
    const chunks = [];
    let error = null;
    let finished = false;
    let commit = false;
    let parserError = null;
    const parser = createSseParser((event) => {
        const result = machine.feed(event);
        for (const item of result.output) {
            chunks.push(item.data);
        }
        if (result.error && error === null) {
            error = result.error;
        }
        if (result.commit) {
            commit = true;
        }
        if (result.finished) {
            finished = true;
        }
    }, {
        onError: (err) => {
            parserError = err.message;
        },
    });
    for (const chunk of rawChunks) {
        parser.push(chunk);
    }
    parser.end();
    const end = machine.finish();
    return {
        chunks,
        error: parserError || error,
        finished,
        commit,
        end,
    };
}

function sse(events, eol = '\n') {
    let out = '';
    for (const event of events) {
        if (event.comment) {
            out += `: ${event.comment}${eol}`;
        }
        if (event.event) {
            out += `event: ${event.event}${eol}`;
        }
        for (const dataLine of event.dataLines) {
            out += `data: ${dataLine}${eol}`;
        }
        out += eol;
    }
    return out;
}

function jsonEvent(type, payload, eol = '\n') {
    return sse([{
        event: type,
        dataLines: [JSON.stringify({ type, ...payload })],
    }], eol);
}

function chunkOf(face, event) {
    const machine = createStreamStateMachine(face, 'fallback-model');
    return { machine, result: machine.feed(event) };
}

test('anthropic stream state machine handles SSE chunk boundaries, UTF-8, CRLF and multiline data', () => {
    const machine = createStreamStateMachine('anthropic', 'fallback-model');
    const eol = '\r\n';
    const events = [
        `: keep-alive${eol}`,
        `event: message_start${eol}data: {"type":"message_start","message":{"id":"msg_s1","model":"claude-stream","created_at":1700000200,"usage":{"input_tokens":10,"cache_creation_input_tokens":1,"cache_read_input_tokens":2,"output_tokens":1}}}${eol}${eol}`,
        jsonEvent('ping', {}, eol),
        jsonEvent('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }, eol),
        jsonEvent('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '你好' } }, eol),
        jsonEvent('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '世界' } }, eol),
        jsonEvent('content_block_stop', { index: 0 }, eol),
        // 多行 data 拆开 JSON，测试 join 后仍是合法 JSON。
        [
            'event: message_delta',
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn",',
            'data: "stop_sequence":null},"usage":{"output_tokens":5}}',
            '',
            '',
        ].join(eol),
        jsonEvent('message_stop', {}, eol),
    ].join('');

    // 按单字节 Buffer 推入，覆盖 UTF-8 多字节跨 chunk 与 CRLF 跨 chunk。
    const raw = Buffer.from(events, 'utf8');
    const chunks = [];
    for (const byte of raw) {
        chunks.push(Buffer.from([byte]));
    }
    const out = feedRawThroughParser(machine, chunks);
    assert.equal(out.error, null);
    assert.equal(out.commit, true);
    assert.equal(out.finished, true);
    assert.equal(out.end.error, null);
    assert.equal(out.end.finished, true);

    assert.equal(out.chunks.length, 3);
    assert.deepEqual(out.chunks[0], {
        id: 'msg_s1',
        object: 'chat.completion.chunk',
        created: 1700000200,
        model: 'claude-stream',
        choices: [{ index: 0, delta: { content: '你好' }, finish_reason: null }],
    });
    assert.deepEqual(out.chunks[1].choices[0], {
        index: 0,
        delta: { content: '世界' },
        finish_reason: null,
    });
    assert.deepEqual(out.chunks[2], {
        id: 'msg_s1',
        object: 'chat.completion.chunk',
        created: 1700000200,
        model: 'claude-stream',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 },
    });
});

test('anthropic stream ignores ping/unknown/thinking content and maps refusal finish', () => {
    const machine = createStreamStateMachine('anthropic', 'fb');
    const results = [
        machine.feed({ event: 'ping', data: JSON.stringify({ type: 'ping' }) }),
        machine.feed({ event: null, data: JSON.stringify({ type: 'unknown_event', x: 1 }) }),
        machine.feed({
            event: 'message_start',
            data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
        }),
        machine.feed({
            event: 'content_block_start',
            data: JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
        }),
        machine.feed({
            event: 'content_block_delta',
            data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'secret' } }),
        }),
        machine.feed({
            event: 'content_block_start',
            data: JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
        }),
        machine.feed({
            event: 'content_block_delta',
            data: JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'visible' } }),
        }),
        machine.feed({
            event: 'message_delta',
            data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 2 } }),
        }),
        machine.feed({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) }),
    ];
    for (const result of results.slice(0, 5)) {
        assert.equal(result.error, null);
        assert.equal(result.output.length, 0);
    }
    assert.deepEqual(results[6].output, [{
        data: {
            id: 'm',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'c',
            choices: [{ index: 0, delta: { content: 'visible' }, finish_reason: null }],
        },
    }]);
    assert.equal(results[6].commit, true);
    assert.equal(results[8].finished, true);
    assert.equal(results[8].output.length, 1);
    assert.equal(results[8].output[0].data.choices[0].finish_reason, 'content_filter');
    assert.deepEqual(results[8].output[0].data.usage, {
        prompt_tokens: 1,
        completion_tokens: 2,
        total_tokens: 3,
    });
    assert.equal(machine.finish().finished, true);
});

test('anthropic stream: null stop_reason on message_delta is not terminal and message_stop fails closed', () => {
    const machine = createStreamStateMachine('anthropic', 'fb');
    machine.feed({
        event: 'message_start',
        data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
    });
    const content = machine.feed({
        event: 'content_block_delta',
        data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }),
    });
    assert.equal(content.error, null);
    assert.equal(content.commit, true);
    assert.equal(content.finished, false);

    const delta = machine.feed({
        event: 'message_delta',
        data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 3 } }),
    });
    assert.equal(delta.error, null);
    assert.equal(delta.output.length, 0);
    assert.equal(delta.finished, false);

    const stop = machine.feed({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) });
    assert.equal(stop.error, 'missing_stop_reason');
    assert.equal(stop.output.length, 0);
    assert.equal(stop.finished, false);
    assert.equal(machine.finish().error, 'missing_stop_reason');
});

test('anthropic stream: null stop_reason followed by real stop_reason succeeds', () => {
    const machine = createStreamStateMachine('anthropic', 'fb');
    machine.feed({
        event: 'message_start',
        data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 2 } } }),
    });
    const first = machine.feed({
        event: 'message_delta',
        data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 1 } }),
    });
    assert.equal(first.error, null);
    const second = machine.feed({
        event: 'message_delta',
        data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }),
    });
    assert.equal(second.error, null);
    const stop = machine.feed({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) });
    assert.equal(stop.error, null);
    assert.equal(stop.finished, true);
    assert.equal(stop.output[0].data.choices[0].finish_reason, 'stop');
    assert.deepEqual(stop.output[0].data.usage, {
        prompt_tokens: 2,
        completion_tokens: 4,
        total_tokens: 6,
    });
});

test('anthropic stream: message_start output_tokens is used when message_delta has no usage', () => {
    const machine = createStreamStateMachine('anthropic', 'fb');
    const start = machine.feed({
        event: 'message_start',
        data: JSON.stringify({
            type: 'message_start',
            message: { id: 'm', model: 'c', usage: { input_tokens: 2, output_tokens: 5 } },
        }),
    });
    assert.equal(start.error, null);
    const delta = machine.feed({
        event: 'message_delta',
        data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
    });
    assert.equal(delta.error, null);
    const stop = machine.feed({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) });
    assert.equal(stop.error, null);
    assert.deepEqual(stop.output[0].data.usage, {
        prompt_tokens: 2,
        completion_tokens: 5,
        total_tokens: 7,
    });
});

test('anthropic stream: pause_turn, tool_use and unknown stop reasons fail closed', () => {
    for (const stopReason of ['pause_turn', 'tool_use', 'mystery']) {
        const machine = createStreamStateMachine('anthropic', 'fb');
        machine.feed({
            event: 'message_start',
            data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
        });
        machine.feed({
            event: 'content_block_delta',
            data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } }),
        });
        const delta = machine.feed({
            event: 'message_delta',
            data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } }),
        });
        assert.equal(delta.error, null, stopReason);
        const stop = machine.feed({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) });
        assert.equal(stop.error, 'unsupported_stop_reason', stopReason);
        assert.equal(stop.output.length, 0, stopReason);
        assert.equal(machine.finish().error, 'unsupported_stop_reason', stopReason);
    }
});

test('anthropic stream: error event fails without terminal or [DONE]', () => {
    const { machine, result } = chunkOf('anthropic', {
        event: 'error',
        data: JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }),
    });
    assert.equal(result.error, 'upstream_error');
    assert.equal(result.output.length, 0);
    assert.equal(result.finished, false);
    assert.equal(result.commit, false);
    assert.equal(machine.finish().error, 'upstream_error');
    assert.equal(machine.feed({ event: 'ping', data: JSON.stringify({ type: 'ping' }) }).error, 'upstream_error');
});

test('anthropic stream: unsupported blocks/deltas, bad usage and malformed events fail closed', () => {
    const cases = [
        [
            'tool_use block',
            [
                {
                    event: 'message_start',
                    data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
                },
                {
                    event: 'content_block_start',
                    data: JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'n', input: {} } }),
                },
            ],
            'unsupported_block_type',
        ],
        [
            'input_json_delta',
            [
                {
                    event: 'message_start',
                    data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
                },
                {
                    event: 'content_block_start',
                    data: JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
                },
                {
                    event: 'content_block_delta',
                    data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } }),
                },
            ],
            'unsupported_delta_type',
        ],
        [
            'text_delta on thinking block',
            [
                {
                    event: 'message_start',
                    data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
                },
                {
                    event: 'content_block_start',
                    data: JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
                },
                {
                    event: 'content_block_delta',
                    data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'leak' } }),
                },
            ],
            'invalid_block_type',
        ],
        [
            'delta before message_start',
            [{
                event: 'content_block_delta',
                data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } }),
            }],
            'missing_message_start',
        ],
        [
            'bad start usage',
            [{
                event: 'message_start',
                data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: -1 } } }),
            }],
            'invalid_usage',
        ],
        [
            'bad delta usage',
            [
                {
                    event: 'message_start',
                    data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
                },
                {
                    event: 'message_delta',
                    data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1.5 } }),
                },
            ],
            'invalid_usage',
        ],
        [
            'missing payload type',
            [{ event: 'ping', data: JSON.stringify({}) }],
            'missing_event_type',
        ],
        [
            'event type mismatch',
            [{ event: 'message_start', data: JSON.stringify({ type: 'ping' }) }],
            'event_type_mismatch',
        ],
        [
            'invalid json',
            [{ event: 'ping', data: '{bad' }],
            'invalid_json',
        ],
    ];
    for (const [name, events, expectedError] of cases) {
        const machine = createStreamStateMachine('anthropic', 'fb');
        let error = null;
        for (const event of events) {
            const result = machine.feed(event);
            if (result.error) {
                error = result.error;
                break;
            }
        }
        assert.equal(error, expectedError, name);
        assert.equal(machine.finish().error, expectedError, name);
    }
});

test('anthropic stream: missing terminal on finish and duplicate message_stop', () => {
    const machine = createStreamStateMachine('anthropic', 'fb');
    machine.feed({
        event: 'message_start',
        data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
    });
    const content = machine.feed({
        event: 'content_block_delta',
        data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }),
    });
    assert.equal(content.error, null);
    const end = machine.finish();
    assert.equal(end.error, 'missing_terminal');
    assert.equal(end.finished, false);
    assert.equal(end.output.length, 0);

    const machine2 = createStreamStateMachine('anthropic', 'fb');
    machine2.feed({
        event: 'message_start',
        data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
    });
    machine2.feed({
        event: 'message_delta',
        data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
    });
    const stop = machine2.feed({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) });
    assert.equal(stop.error, null);
    assert.equal(stop.finished, true);
    const dup = machine2.feed({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) });
    assert.equal(dup.error, 'duplicate_terminal');
    assert.equal(dup.output.length, 0);
    assert.equal(machine2.finish().error, 'duplicate_terminal');
});

test('anthropic stream tolerates keepalive ping after terminal without failing', () => {
    const machine = createStreamStateMachine('anthropic', 'fb');
    machine.feed({
        event: 'message_start',
        data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
    });
    machine.feed({
        event: 'message_delta',
        data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
    });
    const stop = machine.feed({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) });
    assert.equal(stop.error, null);
    assert.equal(stop.finished, true);
    const ping = machine.feed({ event: 'ping', data: JSON.stringify({ type: 'ping' }) });
    assert.equal(ping.error, null);
    assert.equal(ping.finished, true);
    assert.equal(ping.output.length, 0);
    const end = machine.finish();
    assert.equal(end.error, null);
    assert.equal(end.finished, true);
});

test('anthropic stream: content_block_stop is ignored and lone text_delta works for minimal streams', () => {
    const machine = createStreamStateMachine('anthropic', 'fb');
    machine.feed({
        event: 'message_start',
        data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
    });
    const stop = machine.feed({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: 9 }) });
    assert.equal(stop.error, null);
    assert.equal(stop.output.length, 0);
    const content = machine.feed({
        event: 'content_block_delta',
        data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
    });
    assert.equal(content.error, null);
    assert.equal(content.output[0].data.choices[0].delta.content, 'ok');
});

test('responses stream state machine maps created/deltas/completed with usage details', () => {
    const machine = createStreamStateMachine('responses', 'fallback-model');
    const events = [
        jsonEvent('response.created', {
            response: {
                id: 'resp_s1',
                model: 'gpt-stream',
                created_at: 1710000000,
                status: 'in_progress',
            },
        }),
        jsonEvent('response.in_progress', {
            response: { id: 'resp_s1', model: 'gpt-stream', created_at: 1710000000 },
        }),
        jsonEvent('response.output_text.delta', { delta: 'Hel' }),
        jsonEvent('response.output_text.delta', { delta: 'lo' }),
        jsonEvent('response.completed', {
            response: {
                id: 'resp_s1',
                model: 'gpt-stream',
                created_at: 1710000000,
                status: 'completed',
                usage: {
                    input_tokens: 8,
                    output_tokens: 3,
                    total_tokens: 11,
                    input_tokens_details: { cached_tokens: 1 },
                    output_tokens_details: { reasoning_tokens: 2 },
                },
            },
        }),
    ].join('');
    const raw = Buffer.from(events, 'utf8');
    const chunks = [];
    // 以 7 字节为步长切分，必然跨 UTF-8/事件行边界。
    for (let offset = 0; offset < raw.length; offset += 7) {
        chunks.push(raw.subarray(offset, offset + 7));
    }
    const out = feedRawThroughParser(machine, chunks);
    assert.equal(out.error, null);
    assert.equal(out.finished, true);
    assert.equal(out.commit, true);
    assert.equal(out.end.error, null);
    assert.equal(out.end.finished, true);
    assert.equal(out.chunks.length, 3);
    assert.deepEqual(out.chunks[0], {
        id: 'resp_s1',
        object: 'chat.completion.chunk',
        created: 1710000000,
        model: 'gpt-stream',
        choices: [{ index: 0, delta: { content: 'Hel' }, finish_reason: null }],
    });
    assert.equal(out.chunks[1].choices[0].delta.content, 'lo');
    assert.deepEqual(out.chunks[2], {
        id: 'resp_s1',
        object: 'chat.completion.chunk',
        created: 1710000000,
        model: 'gpt-stream',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
            prompt_tokens: 8,
            completion_tokens: 3,
            total_tokens: 11,
            prompt_tokens_details: { cached_tokens: 1 },
            output_tokens_details: { reasoning_tokens: 2 },
        },
    });
});

test('responses stream fails closed on response.incomplete instead of emitting a success terminal', () => {
    for (const [eventType, reason] of [
        ['response.completed', 'max_output_tokens'],
        ['response.completed', 'content_filter'],
        ['response.incomplete', 'max_output_tokens'],
        ['response.incomplete', 'content_filter'],
        ['response.incomplete', undefined],
    ]) {
        const machine = createStreamStateMachine('responses', 'fb');
        const delta = machine.feed({
            event: 'response.output_text.delta',
            data: JSON.stringify({ type: 'response.output_text.delta', delta: 'part' }),
        });
        assert.equal(delta.error, null);
        const response = {
            id: 'r',
            status: 'incomplete',
            usage: { input_tokens: 2, output_tokens: 3 },
        };
        if (reason !== undefined) response.incomplete_details = { reason };
        const result = machine.feed({
            event: eventType,
            data: JSON.stringify({ type: eventType, response }),
        });
        assert.equal(result.error, 'upstream_incomplete', `${eventType}/${reason}`);
        assert.equal(result.finished, false);
        assert.equal(result.output.length, 0);
        assert.equal(machine.finish().error, 'upstream_incomplete');
    }
});

test('responses stream fails closed on failed/error/unknown incomplete reason/error field', () => {
    const base = {
        id: 'r',
        status: 'completed',
        output: [],
    };
    const cases = [
        ['response.failed', { type: 'response.failed', response: { ...base, status: 'failed' } }, 'upstream_error'],
        ['error event', { type: 'error', message: 'boom' }, 'upstream_error'],
        ['error field', { type: 'response.completed', response: { ...base, error: { code: 'x' } } }, 'upstream_error'],
        ['failed status', { type: 'response.completed', response: { ...base, status: 'failed' } }, 'upstream_error'],
        ['cancelled status', { type: 'response.completed', response: { ...base, status: 'cancelled' } }, 'upstream_error'],
        ['missing status', { type: 'response.completed', response: { id: 'r' } }, 'invalid_status'],
        ['unknown status', { type: 'response.completed', response: { ...base, status: 'paused' } }, 'invalid_status'],
        ['completed on response.incomplete', { type: 'response.incomplete', response: { ...base, status: 'completed' } }, 'invalid_status'],
        ['incomplete missing reason', { type: 'response.incomplete', response: { id: 'r', status: 'incomplete' } }, 'upstream_incomplete'],
        ['incomplete unknown reason', { type: 'response.incomplete', response: { id: 'r', status: 'incomplete', incomplete_details: { reason: 'other' } } }, 'upstream_incomplete'],
        ['completed output non-array', { type: 'response.completed', response: { ...base, output: 'text' } }, 'invalid_response'],
        ['completed output function_call', { type: 'response.completed', response: { ...base, output: [{ type: 'function_call' }] } }, 'unsupported_output_type'],
        ['completed output refusal', { type: 'response.completed', response: { ...base, output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] } }, 'unsupported_content_type'],
        ['completed output bad text', { type: 'response.completed', response: { ...base, output: [{ type: 'message', content: [{ type: 'output_text', text: 1 }] }] } }, 'invalid_response'],
        ['missing response', { type: 'response.completed' }, 'invalid_payload'],
        ['bad usage', { type: 'response.completed', response: { ...base, usage: { input_tokens: 1 } } }, 'invalid_usage'],
        ['bad cached tokens', { type: 'response.completed', response: { ...base, usage: { input_tokens: 1, output_tokens: 2, input_tokens_details: { cached_tokens: -1 } } } }, 'invalid_usage'],
    ];
    for (const [name, payload, expectedError] of cases) {
        const machine = createStreamStateMachine('responses', 'fb');
        const result = machine.feed({
            event: payload.type,
            data: JSON.stringify(payload),
        });
        assert.equal(result.error, expectedError, name);
        assert.equal(result.output.length, 0, name);
        assert.equal(result.finished, false, name);
        assert.equal(machine.finish().error, expectedError, name);
    }
});

test('responses stream ignores unknown events and rejects invalid delta, json and type mismatch', () => {
    const machine = createStreamStateMachine('responses', 'fb');
    const unknown = machine.feed({
        event: 'response.output_text.done',
        data: JSON.stringify({ type: 'response.output_text.done', text: 'ignored' }),
    });
    assert.equal(unknown.error, null);
    assert.equal(unknown.output.length, 0);
    const unknown2 = machine.feed({
        event: 'response.output_item.added',
        data: JSON.stringify({ type: 'response.output_item.added', item: { type: 'message' } }),
    });
    assert.equal(unknown2.error, null);
    assert.equal(unknown2.output.length, 0);

    const badDelta = createStreamStateMachine('responses', 'fb').feed({
        event: 'response.output_text.delta',
        data: JSON.stringify({ type: 'response.output_text.delta', delta: 5 }),
    });
    assert.equal(badDelta.error, 'invalid_payload');

    const badJson = createStreamStateMachine('responses', 'fb').feed({
        event: 'response.output_text.delta',
        data: 'not-json',
    });
    assert.equal(badJson.error, 'invalid_json');

    const mismatch = createStreamStateMachine('responses', 'fb').feed({
        event: 'response.output_text.delta',
        data: JSON.stringify({ type: 'response.completed' }),
    });
    assert.equal(mismatch.error, 'event_type_mismatch');

    const missingType = createStreamStateMachine('responses', 'fb').feed({
        event: 'response.output_text.delta',
        data: JSON.stringify({ delta: 'x' }),
    });
    assert.equal(missingType.error, 'missing_event_type');
});

test('responses stream: missing terminal, duplicate terminal and event after terminal fail closed', () => {
    const machine = createStreamStateMachine('responses', 'fb');
    const delta = machine.feed({
        event: 'response.output_text.delta',
        data: JSON.stringify({ type: 'response.output_text.delta', delta: 'partial' }),
    });
    assert.equal(delta.error, null);
    assert.equal(delta.commit, true);
    const end = machine.finish();
    assert.equal(end.error, 'missing_terminal');
    assert.equal(end.finished, false);
    assert.equal(end.output.length, 0);

    const terminal = JSON.stringify({
        type: 'response.completed',
        response: { id: 'r', status: 'completed', usage: { input_tokens: 1, output_tokens: 2 } },
    });
    const machine2 = createStreamStateMachine('responses', 'fb');
    const first = machine2.feed({ event: 'response.completed', data: terminal });
    assert.equal(first.error, null);
    assert.equal(first.finished, true);
    const dup = machine2.feed({ event: 'response.completed', data: terminal });
    assert.equal(dup.error, 'duplicate_terminal');
    assert.equal(dup.output.length, 0);
    assert.equal(machine2.finish().error, 'duplicate_terminal');
    assert.equal(machine2.feed({
        event: 'response.output_text.delta',
        data: JSON.stringify({ type: 'response.output_text.delta', delta: 'late' }),
    }).error, 'duplicate_terminal');
});

test('stream state machines reject unsupported faces, malformed events and finish cleanly after terminal', () => {
    for (const face of FACES) {
        const machine = createStreamStateMachine(face, 'fb');
        assert.equal(machine.feed(null).error, 'invalid_event');
        assert.equal(machine.feed({ event: 'x', data: 5 }).error, 'invalid_event');
        assert.equal(machine.feed({ event: 5, data: '{}' }).error, 'invalid_event');
    }
    const unsupported = createStreamStateMachine('chat', 'fb');
    assert.equal(unsupported.feed({ event: 'x', data: '{}' }).error, 'unsupported_face');
    assert.equal(unsupported.finish().error, 'unsupported_face');

    const anthropic = createStreamStateMachine('anthropic', 'fb');
    anthropic.feed({
        event: 'message_start',
        data: JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1 } } }),
    });
    anthropic.feed({
        event: 'message_delta',
        data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
    });
    anthropic.feed({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) });
    const clean = anthropic.finish();
    assert.deepEqual(clean, { output: [], error: null, finished: true, commit: false });
});
