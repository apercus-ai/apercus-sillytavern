'use strict';

// 有界 SSE 解析器与格式化工具（纯 Node 原生能力，无外部依赖）。
// 解析按行处理：支持跨 chunk 的 UTF-8、CRLF/LF、多行 data、event 与注释；
// 单事件缓冲超过 maxEventBytes 时触发 onError(new Error('event_too_large'))
// 并停止后续分发（fail-closed，缓冲清零）。

const { TextDecoder } = require('node:util');

const DEFAULT_MAX_EVENT_BYTES = 4 * 1024 * 1024;

function createSseParser(onEvent, options) {
    if (typeof onEvent !== 'function') {
        throw new TypeError('onEvent must be a function');
    }
    if (typeof options === 'function') {
        options = { onError: options };
    } else if (options === undefined || options === null) {
        options = {};
    } else if (typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError('options must be an object');
    }

    const maxEventBytes = options.maxEventBytes === undefined
        ? DEFAULT_MAX_EVENT_BYTES
        : options.maxEventBytes;
    if (!Number.isSafeInteger(maxEventBytes) || maxEventBytes <= 0) {
        throw new TypeError('maxEventBytes must be a positive integer');
    }
    const onError = typeof options.onError === 'function' ? options.onError : null;

    function newDecoder() {
        return new TextDecoder('utf-8', { fatal: true });
    }
    let decoder = newDecoder();
    let lineBuf = '';
    let lineBytes = 0;
    let eventName = null;
    let dataLines = [];
    let eventBytes = 0;
    let failed = false;
    let ended = false;
    let streamStart = true;

    function resetEvent() {
        eventName = null;
        dataLines = [];
        eventBytes = 0;
    }

    function failWith(code) {
        if (failed) {
            return;
        }
        failed = true;
        lineBuf = '';
        lineBytes = 0;
        resetEvent();
        if (onError) {
            onError(new Error(code));
        }
    }

    function failTooLarge() {
        failWith('event_too_large');
    }

    function failInvalidUtf8() {
        failWith('invalid_utf8');
    }

    function dispatch() {
        const hasData = dataLines.length > 0;
        // SSE 规范：data 缓冲为空的事件（如 keepalive event: ping）不触发分发，
        // 只丢弃事件名与字段，避免把空载荷交给上层当作坏 JSON。
        if (!hasData) {
            resetEvent();
            return;
        }
        const payload = {
            event: eventName,
            data: dataLines.join('\n'),
        };
        // 先重置状态再回调，避免回调抛错后残留状态。
        resetEvent();
        onEvent(payload);
    }

    function processLine(line) {
        if (streamStart) {
            streamStart = false;
            if (line.startsWith('\uFEFF')) line = line.slice(1);
        }
        if (line === '') {
            dispatch();
            return;
        }
        if (line.startsWith(':')) {
            return;
        }
        const colon = line.indexOf(':');
        let field;
        let value;
        if (colon === -1) {
            field = line;
            value = '';
        } else {
            field = line.slice(0, colon);
            value = line.slice(colon + 1);
            if (value.startsWith(' ')) {
                value = value.slice(1);
            }
        }
        if (field === 'event') {
            eventName = value.length > 0 ? value : null;
        } else if (field === 'data') {
            // 网关契约允许 SSE 流首 BOM 与 data 载荷首 BOM；每事件首行剥离一个。
            if (dataLines.length === 0 && value.startsWith('\uFEFF')) {
                value = value.slice(1);
            }
            dataLines.push(value);
        }
        // id / retry / 未知字段按设计忽略。
    }

    function finishLine() {
        let line = lineBuf;
        if (line.endsWith('\r')) {
            line = line.slice(0, -1);
        }
        lineBuf = '';
        const rawBytes = lineBytes;
        lineBytes = 0;

        if (line === '') {
            dispatch();
            return;
        }
        if (eventBytes + rawBytes + 1 > maxEventBytes) {
            failTooLarge();
            return;
        }
        eventBytes += rawBytes + 1;
        processLine(line);
    }

    function appendPartial(text) {
        if (text.length === 0) {
            return;
        }
        const bytes = Buffer.byteLength(text, 'utf8');
        if (eventBytes + lineBytes + bytes > maxEventBytes) {
            failTooLarge();
            return;
        }
        lineBuf += text;
        lineBytes += bytes;
    }

    function consumeText(text) {
        let start = 0;
        while (start < text.length) {
            if (failed) {
                return;
            }
            const newline = text.indexOf('\n', start);
            if (newline === -1) {
                appendPartial(text.slice(start));
                return;
            }
            const segment = text.slice(start, newline);
            appendPartial(segment);
            if (failed) {
                return;
            }
            finishLine();
            start = newline + 1;
        }
    }

    function push(chunk) {
        if (failed || ended) {
            return;
        }
        if (typeof chunk === 'string') {
            let pending = '';
            try {
                pending = decoder.decode();
            } catch {
                failInvalidUtf8();
                return;
            }
            decoder = newDecoder();
            if (pending) {
                consumeText(pending);
            }
            if (!failed) {
                consumeText(chunk);
            }
            return;
        }
        if (Buffer.isBuffer(chunk)) {
            if (chunk.length === 0) {
                return;
            }
            let text;
            try {
                text = decoder.decode(chunk, { stream: true });
            } catch {
                failInvalidUtf8();
                return;
            }
            consumeText(text);
            return;
        }
        throw new TypeError('chunk must be a Buffer or string');
    }

    function end() {
        if (failed || ended) {
            ended = true;
            return;
        }
        let tail = '';
        try {
            tail = decoder.decode();
        } catch {
            failInvalidUtf8();
            ended = true;
            return;
        }
        decoder = newDecoder();
        if (tail) {
            consumeText(tail);
        }
        if (!failed) {
            // 未以空行终止的残余事件不派发（SSE 规范要求空行分派）。
            lineBuf = '';
            lineBytes = 0;
            resetEvent();
        }
        ended = true;
    }

    return { push, end };
}

function formatSseEvent(input) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new TypeError('event input must be an object');
    }
    const { event, data } = input;
    if (event !== undefined && event !== null && event !== '') {
        if (typeof event !== 'string' || /[\r\n]/.test(event)) {
            throw new TypeError('invalid event name');
        }
    }

    let payload;
    if (typeof data === 'string') {
        payload = data;
    } else {
        payload = JSON.stringify(data);
        if (typeof payload !== 'string') {
            throw new TypeError('data is not JSON-serializable');
        }
    }

    let out = '';
    if (typeof event === 'string' && event.length > 0) {
        out += `event: ${event}\n`;
    }
    const lines = payload.split(/\r\n|\r|\n/);
    for (const line of lines) {
        out += `data: ${line}\n`;
    }
    out += '\n';
    return out;
}

function parseJsonData(data) {
    if (typeof data !== 'string') {
        return { ok: false };
    }
    try {
        return { ok: true, value: JSON.parse(data) };
    } catch {
        return { ok: false };
    }
}

module.exports = {
    createSseParser,
    formatSseEvent,
    parseJsonData,
};
