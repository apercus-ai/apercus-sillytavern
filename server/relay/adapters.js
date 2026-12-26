'use strict';

// P0 协议翻译层（OpenAI Chat ⇄ Anthropic Messages / OpenAI Responses）。
// 纯函数 + 有界流式状态机；仅 Node 原生能力，无外部依赖，确定性、fail-closed。
// 不记录/不回显请求内容、上游错误正文或凭据；未知/不支持语义字段显式拒绝。

const { parseJsonData } = require('./sse.js');

const FACES = Object.freeze(['anthropic', 'responses']);

const MAX_MODEL_LENGTH = 512;
const MAX_MESSAGE_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_STOP_SEQUENCES = 4;
const MAX_STOP_STRING_LENGTH = 1024;

const ALLOWED_TOP_LEVEL_FIELDS = new Set([
    'messages',
    'model',
    'stream',
    'temperature',
    'top_p',
    'max_tokens',
    'presence_penalty',
    'frequency_penalty',
    'stop',
    'n',
    'logit_bias',
    'seed',
    'logprobs',
    'top_logprobs',
    'reasoning_effort',
    'verbosity',
    'tools',
    'tool_choice',
    'response_format',
    'top_k',
    'max_completion_tokens',
]);

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isNonNegInt(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

function invalid(field, message) {
    return {
        ok: false,
        code: 'invalid_request',
        field,
        message: message || `请求字段不合法：${field}`,
    };
}

function unsupported(field) {
    return {
        ok: false,
        code: 'unsupported_field',
        field,
        message: `不支持的字段：${field}`,
    };
}

function hasErrorValue(value) {
    if (value === undefined || value === null || value === false || value === '') {
        return false;
    }
    if (typeof value === 'string') {
        return value.length > 0;
    }
    if (Array.isArray(value)) {
        return value.length > 0;
    }
    if (isPlainObject(value)) {
        return Object.keys(value).length > 0;
    }
    return true;
}

function pickModel(value, fallback) {
    if (typeof value === 'string' && value.length > 0) {
        return value;
    }
    if (typeof fallback === 'string' && fallback.length > 0) {
        return fallback;
    }
    return 'unknown';
}

function pickId(value) {
    if (typeof value === 'string' && value.length > 0) {
        return value;
    }
    return 'chatcmpl-relay';
}

function pickCreated(payload) {
    for (const key of ['created_at', 'created']) {
        const value = payload[key];
        if (isNonNegInt(value)) {
            return value;
        }
    }
    return 0;
}

function normalizeContent(content, fieldPrefix) {
    if (typeof content === 'string') {
        if (Buffer.byteLength(content, 'utf8') > MAX_MESSAGE_TEXT_BYTES) {
            return { ok: false, error: invalid(`${fieldPrefix}.content`) };
        }
        return { ok: true, value: content };
    }
    if (Array.isArray(content)) {
        let totalBytes = 0;
        let text = '';
        for (let index = 0; index < content.length; index += 1) {
            const part = content[index];
            const partField = `${fieldPrefix}.content[${index}]`;
            if (!isPlainObject(part)) {
                return { ok: false, error: invalid(partField) };
            }
            if (typeof part.type !== 'string' || part.type.length === 0) {
                return { ok: false, error: invalid(`${partField}.type`) };
            }
            if (part.type !== 'text') {
                return { ok: false, error: unsupported(`${partField}.type`) };
            }
            for (const key of Object.keys(part)) {
                if (key !== 'type' && key !== 'text') {
                    return { ok: false, error: unsupported(`${partField}.${key}`) };
                }
            }
            if (typeof part.text !== 'string') {
                return { ok: false, error: invalid(`${partField}.text`) };
            }
            totalBytes += Buffer.byteLength(part.text, 'utf8');
            if (totalBytes > MAX_MESSAGE_TEXT_BYTES) {
                return { ok: false, error: invalid(`${fieldPrefix}.content`) };
            }
            text += part.text;
        }
        return { ok: true, value: text };
    }
    return { ok: false, error: invalid(`${fieldPrefix}.content`) };
}

function validateChatRequest(face, body) {
    if (!FACES.includes(face)) {
        return invalid('face', '不支持的协议面');
    }
    if (!isPlainObject(body)) {
        return invalid('body', '请求体必须是对象');
    }

    for (const key of Object.keys(body)) {
        if (!ALLOWED_TOP_LEVEL_FIELDS.has(key)) {
            return unsupported(key);
        }
    }

    // 默认/空字段省略；非默认且未核实的能力字段固定拒绝。
    if (!(body.presence_penalty === undefined || body.presence_penalty === null || body.presence_penalty === 0)) {
        return unsupported('presence_penalty');
    }
    if (!(body.frequency_penalty === undefined || body.frequency_penalty === null || body.frequency_penalty === 0)) {
        return unsupported('frequency_penalty');
    }
    if (body.logit_bias !== undefined && body.logit_bias !== null) {
        if (!(isPlainObject(body.logit_bias) && Object.keys(body.logit_bias).length === 0)) {
            return unsupported('logit_bias');
        }
    }
    if (body.seed !== undefined && body.seed !== null) {
        return unsupported('seed');
    }
    if (body.logprobs !== undefined && body.logprobs !== null && body.logprobs !== false) {
        return unsupported('logprobs');
    }
    if (body.top_logprobs !== undefined && body.top_logprobs !== null) {
        return unsupported('top_logprobs');
    }
    if (body.reasoning_effort !== undefined && body.reasoning_effort !== null && body.reasoning_effort !== '') {
        return unsupported('reasoning_effort');
    }
    if (body.verbosity !== undefined && body.verbosity !== null && body.verbosity !== '') {
        return unsupported('verbosity');
    }
    if (body.tools !== undefined && body.tools !== null) {
        if (!(Array.isArray(body.tools) && body.tools.length === 0)) {
            return unsupported('tools');
        }
    }
    if (body.tool_choice !== undefined && body.tool_choice !== null) {
        return unsupported('tool_choice');
    }
    if (body.response_format !== undefined && body.response_format !== null) {
        return unsupported('response_format');
    }
    if (body.top_k !== undefined && body.top_k !== null) {
        return unsupported('top_k');
    }
    if (body.max_completion_tokens !== undefined && body.max_completion_tokens !== null) {
        return unsupported('max_completion_tokens');
    }

    if (body.n !== undefined && body.n !== 1) {
        if (Number.isSafeInteger(body.n) && body.n > 1) {
            return unsupported('n');
        }
        return invalid('n');
    }

    if (typeof body.model !== 'string' || body.model.length === 0 || body.model.length > MAX_MODEL_LENGTH) {
        return invalid('model');
    }
    const model = body.model;

    if (!Array.isArray(body.messages) || body.messages.length === 0) {
        return invalid('messages');
    }

    const systemBlocks = [];
    const messages = [];
    let seenNonSystem = false;

    for (let index = 0; index < body.messages.length; index += 1) {
        const message = body.messages[index];
        const messageField = `messages[${index}]`;
        if (!isPlainObject(message)) {
            return invalid(messageField);
        }
        for (const key of Object.keys(message)) {
            if (key !== 'role' && key !== 'content') {
                return unsupported(`${messageField}.${key}`);
            }
        }
        if (typeof message.role !== 'string' || message.role.length === 0) {
            return invalid(`${messageField}.role`);
        }
        const role = message.role;

        if (role === 'system' || role === 'developer') {
            if (seenNonSystem) {
                return invalid(`${messageField}.role`, 'system/developer 消息只能位于开头连续块');
            }
            const normalizedContent = normalizeContent(message.content, messageField);
            if (!normalizedContent.ok) {
                return normalizedContent.error;
            }
            systemBlocks.push(normalizedContent.value);
        } else if (role === 'user' || role === 'assistant') {
            seenNonSystem = true;
            const normalizedContent = normalizeContent(message.content, messageField);
            if (!normalizedContent.ok) {
                return normalizedContent.error;
            }
            messages.push({ role, content: normalizedContent.value });
        } else if (role === 'tool' || role === 'function') {
            return unsupported(`${messageField}.role`);
        } else {
            return invalid(`${messageField}.role`);
        }
    }

    if (messages.length === 0) {
        return invalid('messages', '至少需要一条 user/assistant 消息');
    }

    if (!Number.isSafeInteger(body.max_tokens) || body.max_tokens <= 0) {
        return invalid('max_tokens');
    }
    const maxTokens = body.max_tokens;

    let stream = false;
    if (body.stream !== undefined) {
        if (typeof body.stream !== 'boolean') {
            return invalid('stream');
        }
        stream = body.stream;
    }

    let temperature;
    if (body.temperature !== undefined && body.temperature !== null) {
        if (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature)) {
            return invalid('temperature');
        }
        const maxTemperature = face === 'anthropic' ? 1 : 2;
        if (body.temperature < 0 || body.temperature > maxTemperature) {
            return invalid('temperature');
        }
        temperature = body.temperature;
    }

    let topP;
    if (body.top_p !== undefined && body.top_p !== null) {
        if (typeof body.top_p !== 'number' || !Number.isFinite(body.top_p) || body.top_p < 0 || body.top_p > 1) {
            return invalid('top_p');
        }
        topP = body.top_p;
    }

    let stop;
    if (body.stop !== undefined && body.stop !== null) {
        if (face === 'anthropic') {
            if (typeof body.stop === 'string') {
                if (body.stop !== '') {
                    if (body.stop.length > MAX_STOP_STRING_LENGTH) {
                        return invalid('stop');
                    }
                    stop = [body.stop];
                }
            } else if (Array.isArray(body.stop)) {
                if (body.stop.length > MAX_STOP_SEQUENCES) {
                    return invalid('stop');
                }
                const normalizedStop = [];
                for (const value of body.stop) {
                    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_STOP_STRING_LENGTH) {
                        return invalid('stop');
                    }
                    normalizedStop.push(value);
                }
                if (normalizedStop.length > 0) {
                    stop = normalizedStop;
                }
            } else {
                return invalid('stop');
            }
        } else {
            if (typeof body.stop === 'string') {
                if (body.stop !== '') {
                    return unsupported('stop');
                }
            } else if (Array.isArray(body.stop)) {
                if (body.stop.length > 0) {
                    return unsupported('stop');
                }
            } else {
                return invalid('stop');
            }
        }
    }

    const normalized = {
        model,
        messages,
        stream,
        max_tokens: maxTokens,
    };
    if (temperature !== undefined) {
        normalized.temperature = temperature;
    }
    if (topP !== undefined) {
        normalized.top_p = topP;
    }
    if (stop !== undefined) {
        normalized.stop = stop;
    }
    if (systemBlocks.length > 0) {
        const system = systemBlocks.join('\n\n');
        if (system.length > 0) {
            normalized.system = system;
        }
    }
    return { ok: true, value: normalized };
}

function collectContentText(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        let text = '';
        for (const part of content) {
            if (!isPlainObject(part) || part.type !== 'text' || typeof part.text !== 'string') {
                throw new TypeError('invalid message content');
            }
            text += part.text;
        }
        return text;
    }
    throw new TypeError('invalid message content');
}

function splitSystemAndMessages(normalized) {
    if (!isPlainObject(normalized)) {
        throw new TypeError('invalid normalized request');
    }
    if (typeof normalized.model !== 'string' || normalized.model.length === 0 || normalized.model.length > MAX_MODEL_LENGTH) {
        throw new TypeError('invalid model');
    }
    if (!Array.isArray(normalized.messages) || normalized.messages.length === 0) {
        throw new TypeError('invalid messages');
    }
    if (!Number.isSafeInteger(normalized.max_tokens) || normalized.max_tokens <= 0) {
        throw new TypeError('invalid max_tokens');
    }
    if (normalized.stream !== undefined && typeof normalized.stream !== 'boolean') {
        throw new TypeError('invalid stream');
    }

    const systemParts = [];
    if (normalized.system !== undefined && normalized.system !== null) {
        if (typeof normalized.system !== 'string') {
            throw new TypeError('invalid system');
        }
        if (normalized.system.length > 0) {
            systemParts.push(normalized.system);
        }
    }

    const messages = [];
    let seenNonSystem = false;
    for (const message of normalized.messages) {
        if (!isPlainObject(message) || typeof message.role !== 'string') {
            throw new TypeError('invalid message');
        }
        if (message.role === 'system' || message.role === 'developer') {
            if (seenNonSystem) {
                throw new TypeError('system/developer message must be leading');
            }
            const text = collectContentText(message.content);
            if (text.length > 0) {
                systemParts.push(text);
            }
        } else if (message.role === 'user' || message.role === 'assistant') {
            seenNonSystem = true;
            messages.push({ role: message.role, content: collectContentText(message.content) });
        } else {
            throw new TypeError('invalid message role');
        }
    }

    if (messages.length === 0) {
        throw new TypeError('messages required');
    }

    return {
        system: systemParts.join('\n\n'),
        messages,
    };
}

function normalizeStopForBuild(stop) {
    if (stop === undefined || stop === null) {
        return [];
    }
    if (typeof stop === 'string') {
        return stop.length > 0 ? [stop] : [];
    }
    if (!Array.isArray(stop)) {
        throw new TypeError('invalid stop');
    }
    const result = [];
    for (const value of stop) {
        if (typeof value !== 'string' || value.length === 0 || value.length > MAX_STOP_STRING_LENGTH) {
            throw new TypeError('invalid stop');
        }
        result.push(value);
    }
    if (result.length > MAX_STOP_SEQUENCES) {
        throw new TypeError('invalid stop');
    }
    return result;
}

function mergeAdjacentSameRole(messages) {
    const merged = [];
    for (const message of messages) {
        const last = merged[merged.length - 1];
        if (last && last.role === message.role) {
            // Anthropic 支持多 text block：保留每条原消息为独立 block，不能
            // 插入额外分隔符改变文本内容。
            if (Array.isArray(last.content)) {
                last.content.push({ type: 'text', text: message.content });
            } else {
                last.content = [
                    { type: 'text', text: last.content },
                    { type: 'text', text: message.content },
                ];
            }
        } else {
            merged.push({ role: message.role, content: message.content });
        }
    }
    return merged;
}

function buildUpstreamBody(face, normalized) {
    if (!FACES.includes(face)) {
        throw new TypeError('unsupported face');
    }
    const { system, messages } = splitSystemAndMessages(normalized);
    const stream = normalized.stream === true;

    if (face === 'anthropic') {
        const stopSequences = normalizeStopForBuild(normalized.stop);
        const body = {
            model: normalized.model,
            max_tokens: normalized.max_tokens,
            messages: mergeAdjacentSameRole(messages),
        };
        if (system.length > 0) {
            body.system = system;
        }
        if (typeof normalized.temperature === 'number') {
            body.temperature = normalized.temperature;
        }
        if (typeof normalized.top_p === 'number') {
            body.top_p = normalized.top_p;
        }
        if (stopSequences.length > 0) {
            body.stop_sequences = stopSequences;
        }
        body.stream = stream;
        return body;
    }

    // responses：stop 无对应字段，携带非空 stop 必须拒绝而非静默丢弃。
    const stop = normalizeStopForBuild(normalized.stop);
    if (stop.length > 0) {
        throw new TypeError('stop is not supported for responses');
    }

    const input = messages.map((message) => ({
        role: message.role,
        content: [
            {
                type: message.role === 'user' ? 'input_text' : 'output_text',
                text: message.content,
            },
        ],
    }));
    const body = {
        model: normalized.model,
        input,
    };
    if (system.length > 0) {
        body.instructions = system;
    }
    body.max_output_tokens = normalized.max_tokens;
    body.stream = stream;
    body.store = false;
    if (typeof normalized.temperature === 'number') {
        body.temperature = normalized.temperature;
    }
    if (typeof normalized.top_p === 'number') {
        body.top_p = normalized.top_p;
    }
    return body;
}

function mapAnthropicStopReason(stopReason) {
    switch (stopReason) {
        case 'end_turn':
        case 'stop_sequence':
            return 'stop';
        case 'max_tokens':
        case 'model_context_window_exceeded':
            return 'length';
        case 'refusal':
            return 'content_filter';
        default:
            // tool_use / pause_turn / 未知值：P0 不伪装为完成。
            return null;
    }
}

function mapAnthropicUsage(usage) {
    if (!isPlainObject(usage)) {
        return { ok: false };
    }
    const cacheCreation = usage.cache_creation_input_tokens === undefined
        ? 0
        : usage.cache_creation_input_tokens;
    const cacheRead = usage.cache_read_input_tokens === undefined
        ? 0
        : usage.cache_read_input_tokens;
    if (!isNonNegInt(usage.input_tokens)
        || !isNonNegInt(usage.output_tokens)
        || !isNonNegInt(cacheCreation)
        || !isNonNegInt(cacheRead)) {
        return { ok: false };
    }
    const prompt = usage.input_tokens + cacheCreation + cacheRead;
    const completion = usage.output_tokens;
    const total = prompt + completion;
    if (!Number.isSafeInteger(prompt) || !Number.isSafeInteger(total)) {
        return { ok: false };
    }
    return {
        ok: true,
        usage: {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: total,
        },
    };
}

function mapResponsesUsage(usage) {
    if (!isPlainObject(usage)) {
        return { ok: false };
    }
    if (!isNonNegInt(usage.input_tokens) || !isNonNegInt(usage.output_tokens)) {
        return { ok: false };
    }
    const input = usage.input_tokens;
    const output = usage.output_tokens;
    if (!Number.isSafeInteger(input + output)) {
        return { ok: false };
    }
    let total;
    if (usage.total_tokens === undefined) {
        total = input + output;
    } else if (isNonNegInt(usage.total_tokens)) {
        total = usage.total_tokens;
    } else {
        return { ok: false };
    }

    const mapped = {
        prompt_tokens: input,
        completion_tokens: output,
        total_tokens: total,
    };

    if (usage.input_tokens_details !== undefined) {
        const details = usage.input_tokens_details;
        if (!isPlainObject(details)) {
            return { ok: false };
        }
        if (details.cached_tokens !== undefined) {
            if (!isNonNegInt(details.cached_tokens)) {
                return { ok: false };
            }
            mapped.prompt_tokens_details = { cached_tokens: details.cached_tokens };
        }
    }
    if (usage.output_tokens_details !== undefined) {
        const details = usage.output_tokens_details;
        if (!isPlainObject(details)) {
            return { ok: false };
        }
        if (details.reasoning_tokens !== undefined) {
            if (!isNonNegInt(details.reasoning_tokens)) {
                return { ok: false };
            }
            mapped.output_tokens_details = { reasoning_tokens: details.reasoning_tokens };
        }
    }
    return { ok: true, usage: mapped };
}

function translateAnthropicResponse(payload, modelFallback) {
    if (payload.type === 'error' || hasErrorValue(payload.error)) {
        return { ok: false, reason: 'upstream_error' };
    }
    if (!Array.isArray(payload.content)) {
        return { ok: false, reason: 'invalid_response' };
    }
    let content = '';
    for (const block of payload.content) {
        if (!isPlainObject(block)) {
            return { ok: false, reason: 'invalid_response' };
        }
        if (block.type !== 'text') {
            return { ok: false, reason: 'unsupported_block_type' };
        }
        if (typeof block.text !== 'string') {
            return { ok: false, reason: 'invalid_response' };
        }
        content += block.text;
    }
    if (typeof payload.stop_reason !== 'string' || payload.stop_reason.length === 0) {
        return { ok: false, reason: 'missing_stop_reason' };
    }
    const finishReason = mapAnthropicStopReason(payload.stop_reason);
    if (finishReason === null) {
        return { ok: false, reason: 'unsupported_stop_reason' };
    }

    let usage;
    if (payload.usage !== undefined && payload.usage !== null) {
        const mapped = mapAnthropicUsage(payload.usage);
        if (!mapped.ok) {
            return { ok: false, reason: 'invalid_usage' };
        }
        usage = mapped.usage;
    }

    const completion = {
        id: pickId(payload.id),
        object: 'chat.completion',
        created: pickCreated(payload),
        model: pickModel(payload.model, modelFallback),
        choices: [
            {
                index: 0,
                message: { role: 'assistant', content },
                finish_reason: finishReason,
            },
        ],
    };
    if (usage) {
        completion.usage = usage;
    }
    return { ok: true, value: completion };
}

function translateResponsesResponse(payload, modelFallback) {
    if (hasErrorValue(payload.error)) {
        return { ok: false, reason: 'upstream_error' };
    }
    if (typeof payload.status !== 'string' || payload.status.length === 0) {
        return { ok: false, reason: 'invalid_status' };
    }
    if (payload.status === 'failed' || payload.status === 'cancelled') {
        return { ok: false, reason: 'upstream_error' };
    }
    if (payload.status !== 'completed' && payload.status !== 'incomplete') {
        return { ok: false, reason: 'invalid_status' };
    }
    if (!Array.isArray(payload.output)) {
        return { ok: false, reason: 'invalid_response' };
    }

    let content = '';
    for (const item of payload.output) {
        if (!isPlainObject(item)) {
            return { ok: false, reason: 'invalid_response' };
        }
        if (item.type !== 'message') {
            return { ok: false, reason: 'unsupported_output_type' };
        }
        if (!Array.isArray(item.content)) {
            return { ok: false, reason: 'invalid_response' };
        }
        for (const part of item.content) {
            if (!isPlainObject(part)) {
                return { ok: false, reason: 'invalid_response' };
            }
            if (part.type !== 'output_text') {
                return { ok: false, reason: 'unsupported_content_type' };
            }
            if (typeof part.text !== 'string') {
                return { ok: false, reason: 'invalid_response' };
            }
            content += part.text;
        }
    }

    let finishReason;
    if (payload.status === 'completed') {
        finishReason = 'stop';
    } else {
        const details = payload.incomplete_details;
        if (!isPlainObject(details) || typeof details.reason !== 'string') {
            return { ok: false, reason: 'invalid_incomplete_reason' };
        }
        if (details.reason === 'max_output_tokens') {
            finishReason = 'length';
        } else if (details.reason === 'content_filter') {
            finishReason = 'content_filter';
        } else {
            return { ok: false, reason: 'invalid_incomplete_reason' };
        }
    }

    let usage;
    if (payload.usage !== undefined && payload.usage !== null) {
        const mapped = mapResponsesUsage(payload.usage);
        if (!mapped.ok) {
            return { ok: false, reason: 'invalid_usage' };
        }
        usage = mapped.usage;
    }

    const completion = {
        id: pickId(payload.id),
        object: 'chat.completion',
        created: pickCreated(payload),
        model: pickModel(payload.model, modelFallback),
        choices: [
            {
                index: 0,
                message: { role: 'assistant', content },
                finish_reason: finishReason,
            },
        ],
    };
    if (usage) {
        completion.usage = usage;
    }
    return { ok: true, value: completion };
}

function translateNonStreamResponse(face, payload, modelFallback) {
    if (!FACES.includes(face)) {
        return { ok: false, reason: 'unsupported_face' };
    }
    if (!isPlainObject(payload)) {
        return { ok: false, reason: 'invalid_response' };
    }
    if (face === 'anthropic') {
        return translateAnthropicResponse(payload, modelFallback);
    }
    return translateResponsesResponse(payload, modelFallback);
}

// ---------------------------------------------------------------------------
// 流式状态机
// ---------------------------------------------------------------------------

function createStreamStateMachine(face, modelFallback) {
    const supportedFace = FACES.includes(face);
    let id = 'chatcmpl-relay';
    let model = pickModel(undefined, modelFallback);
    let created = 0;

    let outputChunks = [];
    let emittedContent = false;
    let finished = false;
    let failed = !supportedFace;
    let errorState = supportedFace ? null : 'unsupported_face';

    // Anthropic 状态
    let messageStarted = false;
    const blocks = new Map();
    let stopReason = null;
    let hasStartUsage = false;
    let inputTokens = 0;
    let cacheCreationTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = null;

    function captureCreated(...values) {
        for (const value of values) {
            if (isNonNegInt(value)) {
                created = value;
                return;
            }
        }
    }

    function makeChunk(delta, finishReason, usage) {
        const chunk = {
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [
                {
                    index: 0,
                    delta,
                    finish_reason: finishReason,
                },
            ],
        };
        if (usage !== undefined) {
            chunk.usage = usage;
        }
        return chunk;
    }

    function emitContent(text) {
        outputChunks.push(makeChunk({ content: text }, null));
        emittedContent = true;
    }

    function fail(reason) {
        failed = true;
        errorState = reason;
        outputChunks = [];
        emittedContent = false;
        return {
            output: [],
            error: reason,
            finished: false,
            commit: false,
        };
    }

    function succeed() {
        const output = outputChunks.map((data) => ({ data }));
        const commit = emittedContent;
        outputChunks = [];
        emittedContent = false;
        return {
            output,
            error: null,
            finished,
            commit,
        };
    }

    function captureAnthropicStart(payload) {
        const message = payload.message;
        if (!isPlainObject(message)) {
            return fail('invalid_payload');
        }
        if (message.id !== undefined) {
            if (typeof message.id !== 'string' || message.id.length === 0) {
                return fail('invalid_payload');
            }
            id = message.id;
        }
        if (message.model !== undefined) {
            if (typeof message.model !== 'string' || message.model.length === 0) {
                return fail('invalid_payload');
            }
            model = message.model;
        }
        captureCreated(message.created_at, message.created, payload.created_at);

        if (message.usage !== undefined && message.usage !== null) {
            const usage = message.usage;
            if (!isPlainObject(usage) || !isNonNegInt(usage.input_tokens)) {
                return fail('invalid_usage');
            }
            const cacheCreation = usage.cache_creation_input_tokens === undefined
                ? 0
                : usage.cache_creation_input_tokens;
            const cacheRead = usage.cache_read_input_tokens === undefined
                ? 0
                : usage.cache_read_input_tokens;
            if (!isNonNegInt(cacheCreation) || !isNonNegInt(cacheRead)) {
                return fail('invalid_usage');
            }
            if (usage.output_tokens !== undefined) {
                if (!isNonNegInt(usage.output_tokens)) return fail('invalid_usage');
                outputTokens = usage.output_tokens;
            }
            hasStartUsage = true;
            inputTokens = usage.input_tokens;
            cacheCreationTokens = cacheCreation;
            cacheReadTokens = cacheRead;
        }
        messageStarted = true;
        return null;
    }

    function feedAnthropic(payload, type) {
        switch (type) {
            case 'ping':
                return null;
            case 'error':
                return fail('upstream_error');
            case 'message_start': {
                if (messageStarted) {
                    return fail('duplicate_message_start');
                }
                return captureAnthropicStart(payload);
            }
            case 'content_block_start': {
                if (!messageStarted) {
                    return fail('missing_message_start');
                }
                if (!isNonNegInt(payload.index)) {
                    return fail('invalid_payload');
                }
                if (blocks.has(payload.index)) {
                    return fail('invalid_block_index');
                }
                const block = payload.content_block;
                if (!isPlainObject(block) || typeof block.type !== 'string') {
                    return fail('invalid_payload');
                }
                if (block.type === 'text') {
                    const text = block.text === undefined ? '' : block.text;
                    if (typeof text !== 'string') {
                        return fail('invalid_payload');
                    }
                    blocks.set(payload.index, 'text');
                    if (text.length > 0) {
                        emitContent(text);
                    }
                    return null;
                }
                if (block.type === 'thinking') {
                    blocks.set(payload.index, 'thinking');
                    return null;
                }
                return fail('unsupported_block_type');
            }
            case 'content_block_delta': {
                if (!messageStarted) {
                    return fail('missing_message_start');
                }
                if (!isNonNegInt(payload.index)) {
                    return fail('invalid_payload');
                }
                const delta = payload.delta;
                if (!isPlainObject(delta) || typeof delta.type !== 'string') {
                    return fail('invalid_payload');
                }
                const blockType = blocks.get(payload.index);
                if (delta.type === 'text_delta') {
                    if (blockType !== undefined && blockType !== 'text') {
                        return fail('invalid_block_type');
                    }
                    if (typeof delta.text !== 'string') {
                        return fail('invalid_payload');
                    }
                    if (!blocks.has(payload.index)) {
                        blocks.set(payload.index, 'text');
                    }
                    emitContent(delta.text);
                    return null;
                }
                if (delta.type === 'thinking_delta') {
                    if (blockType !== undefined && blockType !== 'thinking') {
                        return fail('invalid_block_type');
                    }
                    if (delta.thinking !== undefined && typeof delta.thinking !== 'string') {
                        return fail('invalid_payload');
                    }
                    return null;
                }
                if (delta.type === 'signature_delta') {
                    if (blockType !== undefined && blockType !== 'thinking') {
                        return fail('invalid_block_type');
                    }
                    return null;
                }
                // input_json_delta（工具）与未知 delta 在 P0 固定失败。
                return fail('unsupported_delta_type');
            }
            case 'content_block_stop':
                // 仅关闭块状态，不终止流；按设计忽略（已跟踪块则移除）。
                if (isNonNegInt(payload.index)) {
                    blocks.delete(payload.index);
                }
                return null;
            case 'message_delta': {
                if (!messageStarted) {
                    return fail('missing_message_start');
                }
                if (!isPlainObject(payload.delta)) {
                    return fail('invalid_payload');
                }
                const nextStopReason = payload.delta.stop_reason;
                if (nextStopReason !== undefined && nextStopReason !== null) {
                    if (typeof nextStopReason !== 'string') {
                        return fail('invalid_payload');
                    }
                    if (nextStopReason.length > 0) {
                        stopReason = nextStopReason;
                    }
                }
                if (payload.usage !== undefined && payload.usage !== null) {
                    const usage = payload.usage;
                    if (!isPlainObject(usage) || !isNonNegInt(usage.output_tokens)) {
                        return fail('invalid_usage');
                    }
                    outputTokens = usage.output_tokens;
                }
                return null;
            }
            case 'message_stop': {
                if (!messageStarted) {
                    return fail('missing_message_start');
                }
                if (typeof stopReason !== 'string' || stopReason.length === 0) {
                    return fail('missing_stop_reason');
                }
                const finishReason = mapAnthropicStopReason(stopReason);
                if (finishReason === null) {
                    return fail('unsupported_stop_reason');
                }
                let usage;
                if (hasStartUsage && outputTokens !== null) {
                    const prompt = inputTokens + cacheCreationTokens + cacheReadTokens;
                    const total = prompt + outputTokens;
                    if (!Number.isSafeInteger(prompt) || !Number.isSafeInteger(total)) {
                        return fail('invalid_usage');
                    }
                    usage = {
                        prompt_tokens: prompt,
                        completion_tokens: outputTokens,
                        total_tokens: total,
                    };
                }
                outputChunks.push(makeChunk({}, finishReason, usage));
                finished = true;
                return null;
            }
            default:
                // 未知事件忽略，不冒充文本。
                return null;
        }
    }

    function captureResponseMeta(response) {
        if (!isPlainObject(response)) {
            return;
        }
        if (typeof response.id === 'string' && response.id.length > 0) {
            id = response.id;
        }
        if (typeof response.model === 'string' && response.model.length > 0) {
            model = response.model;
        }
        captureCreated(response.created_at, response.created);
    }

    function handleResponsesTerminal(payload, type) {
        const response = payload.response;
        if (!isPlainObject(response)) {
            return fail('invalid_payload');
        }
        captureResponseMeta(response);
        if (hasErrorValue(response.error)) {
            return fail('upstream_error');
        }
        const status = response.status;
        if (typeof status !== 'string' || status.length === 0) {
            return fail('invalid_status');
        }
        if (status === 'failed' || status === 'cancelled') {
            return fail('upstream_error');
        }
        if (status === 'incomplete') {
            // 设计 §4.8.2：流式 response.incomplete 不补成功终止态，按流失败收口。
            return fail('upstream_incomplete');
        }
        if (status !== 'completed' || type !== 'response.completed') {
            return fail('invalid_status');
        }
        // 终态若携带 output，必须与流式 P0 能力一致：只接受 message/output_text。
        // 缺失 output 时沿用已通过 delta 产出的正文（部分网关终态不重复携带）。
        if (response.output !== undefined) {
            if (!Array.isArray(response.output)) {
                return fail('invalid_response');
            }
            for (const item of response.output) {
                if (!isPlainObject(item)) {
                    return fail('invalid_response');
                }
                if (item.type !== 'message') {
                    return fail('unsupported_output_type');
                }
                if (!Array.isArray(item.content)) {
                    return fail('invalid_response');
                }
                for (const part of item.content) {
                    if (!isPlainObject(part)) {
                        return fail('invalid_response');
                    }
                    if (part.type !== 'output_text') {
                        return fail('unsupported_content_type');
                    }
                    if (typeof part.text !== 'string') {
                        return fail('invalid_response');
                    }
                }
            }
        }

        let usage;
        if (response.usage !== undefined && response.usage !== null) {
            const mapped = mapResponsesUsage(response.usage);
            if (!mapped.ok) {
                return fail('invalid_usage');
            }
            usage = mapped.usage;
        }

        outputChunks.push(makeChunk({}, 'stop', usage));
        finished = true;
        return null;
    }

    function feedResponses(payload, type) {
        switch (type) {
            case 'response.created':
            case 'response.in_progress':
                if (isPlainObject(payload.response)) {
                    captureResponseMeta(payload.response);
                }
                return null;
            case 'response.output_text.delta': {
                if (typeof payload.delta !== 'string') {
                    return fail('invalid_payload');
                }
                emitContent(payload.delta);
                return null;
            }
            case 'response.completed':
            case 'response.incomplete':
                return handleResponsesTerminal(payload, type);
            case 'response.failed':
            case 'error':
                return fail('upstream_error');
            default:
                // 未知事件忽略（不产出正文）。
                return null;
        }
    }

    function isTerminalType(type) {
        if (face === 'anthropic') {
            return type === 'message_stop';
        }
        return type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed';
    }

    function feed(eventObj) {
        if (failed) {
            return {
                output: [],
                error: errorState,
                finished: false,
                commit: false,
            };
        }
        if (!isPlainObject(eventObj) || typeof eventObj.data !== 'string') {
            return fail('invalid_event');
        }
        if (eventObj.event !== undefined && eventObj.event !== null && typeof eventObj.event !== 'string') {
            return fail('invalid_event');
        }
        const eventName = typeof eventObj.event === 'string' && eventObj.event.length > 0
            ? eventObj.event
            : null;

        if (finished) {
            const parsedForType = parseJsonData(eventObj.data);
            const payloadType = parsedForType.ok && isPlainObject(parsedForType.value)
                && typeof parsedForType.value.type === 'string'
                ? parsedForType.value.type
                : null;
            if (face === 'anthropic' && payloadType === 'ping'
                && (eventName === null || eventName === 'ping')) {
                // Anthropic 可能在实际终止事件之后仍发 keepalive ping；它不改变
                // 已收到的完整回复，不应把成功流判为失败。
                return {
                    output: [],
                    error: null,
                    finished: true,
                    commit: false,
                };
            }
            return fail(isTerminalType(payloadType) ? 'duplicate_terminal' : 'event_after_terminal');
        }

        const parsed = parseJsonData(eventObj.data);
        if (!parsed.ok || !isPlainObject(parsed.value)) {
            return fail('invalid_json');
        }
        const payload = parsed.value;
        if (typeof payload.type !== 'string' || payload.type.length === 0) {
            return fail('missing_event_type');
        }
        if (eventName !== null && eventName !== payload.type) {
            return fail('event_type_mismatch');
        }
        const type = payload.type;

        outputChunks = [];
        emittedContent = false;
        const failure = face === 'anthropic'
            ? feedAnthropic(payload, type)
            : feedResponses(payload, type);
        if (failure) {
            return failure;
        }
        return succeed();
    }

    function finish() {
        if (failed) {
            return {
                output: [],
                error: errorState,
                finished: false,
                commit: false,
            };
        }
        if (finished) {
            return {
                output: [],
                error: null,
                finished: true,
                commit: false,
            };
        }
        failed = true;
        errorState = 'missing_terminal';
        return {
            output: [],
            error: errorState,
            finished: false,
            commit: false,
        };
    }

    return { feed, finish };
}

module.exports = {
    FACES,
    validateChatRequest,
    buildUpstreamBody,
    translateNonStreamResponse,
    createStreamStateMachine,
};
