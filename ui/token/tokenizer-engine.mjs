/**
 * Single static tiktoken encoding engine (o200k_base lite WASM).
 *
 * Pure ESM: no SillyTavern imports, no Node builtins, no runtime downloads
 * beyond the vendored same-origin assets, no generic tokenizer loader and no
 * fromPretrained. The engine tokenizes canonical text as given; callers strip
 * recall tags before counting.
 */

import * as tiktokenGlue from './vendor/tiktoken/tiktoken_bg.mjs';
import {
    LOCAL_TOKENIZER,
    TOKENIZER_ASSET_FILES,
    TOKENIZER_ASSET_SHA256,
} from './model-assets.mjs';

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function errorWithCode(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function toUint8Array(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    throw errorWithCode('tokenizer_asset_invalid', 'tokenizer_asset_invalid');
}

async function defaultLoadAsset(relativePath) {
    if (typeof fetch !== 'function' || typeof URL !== 'function') {
        throw errorWithCode('tokenizer_asset_unavailable', 'tokenizer_asset_unavailable');
    }
    const response = await fetch(new URL(relativePath, import.meta.url));
    if (!response || response.ok !== true) {
        throw errorWithCode('tokenizer_asset_unavailable', 'tokenizer_asset_unavailable');
    }
    return new Uint8Array(await response.arrayBuffer());
}

async function sha256Hex(bytes) {
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (!subtle || typeof subtle.digest !== 'function') return null;
    try {
        const digest = await subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest))
            .map((byte) => byte.toString(16).padStart(2, '0'))
            .join('');
    } catch {
        return null;
    }
}

async function verifyAssetBytes(bytes, expectedHex, label) {
    const actual = await sha256Hex(bytes);
    // In insecure browser contexts crypto.subtle may be unavailable; the
    // static manifest + install-time checks still cover asset provenance.
    if (actual === null) return;
    if (actual !== expectedHex) {
        throw errorWithCode(`${label}_checksum_mismatch`, 'tokenizer_asset_checksum_mismatch');
    }
}

function parseEncoderConfig(bytes) {
    let parsed;
    try {
        parsed = JSON.parse(UTF8_DECODER.decode(bytes));
    } catch {
        throw errorWithCode('tokenizer_asset_invalid', 'tokenizer_asset_invalid');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw errorWithCode('tokenizer_asset_invalid', 'tokenizer_asset_invalid');
    }
    if (typeof parsed.pat_str !== 'string' || parsed.pat_str.length === 0) {
        throw errorWithCode('tokenizer_asset_invalid', 'tokenizer_asset_invalid');
    }
    if (typeof parsed.bpe_ranks !== 'string' || parsed.bpe_ranks.length === 0) {
        throw errorWithCode('tokenizer_asset_invalid', 'tokenizer_asset_invalid');
    }
    if (!parsed.special_tokens || typeof parsed.special_tokens !== 'object'
        || Array.isArray(parsed.special_tokens)) {
        throw errorWithCode('tokenizer_asset_invalid', 'tokenizer_asset_invalid');
    }
    for (const value of Object.values(parsed.special_tokens)) {
        if (!Number.isInteger(value) || value < 0) {
            throw errorWithCode('tokenizer_asset_invalid', 'tokenizer_asset_invalid');
        }
    }
    return {
        patStr: parsed.pat_str,
        specialTokens: parsed.special_tokens,
        bpeRanks: parsed.bpe_ranks,
    };
}

let sharedEnginePromise = null;

async function createTokenizerEngine(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const loadAsset = typeof opts.loadAsset === 'function' ? opts.loadAsset : defaultLoadAsset;
    const verifyChecksums = opts.verifyChecksums !== false;

    const wasmBytes = toUint8Array(await loadAsset(TOKENIZER_ASSET_FILES.wasm));
    const encoderBytes = toUint8Array(await loadAsset(TOKENIZER_ASSET_FILES.encoder));
    if (verifyChecksums) {
        await verifyAssetBytes(wasmBytes, TOKENIZER_ASSET_SHA256.wasm, 'wasm');
        await verifyAssetBytes(encoderBytes, TOKENIZER_ASSET_SHA256.encoder, 'encoder');
    }
    const config = parseEncoderConfig(encoderBytes);

    let instance;
    try {
        const imports = { './tiktoken_bg.js': tiktokenGlue };
        const instantiated = await WebAssembly.instantiate(wasmBytes, imports);
        instance = instantiated instanceof WebAssembly.Instance
            ? instantiated
            : instantiated.instance;
    } catch (error) {
        if (error && error.code) throw error;
        throw errorWithCode('tokenizer_wasm_failed', 'tokenizer_wasm_failed');
    }
    if (!instance || typeof tiktokenGlue.__wbg_set_wasm !== 'function') {
        throw errorWithCode('tokenizer_wasm_failed', 'tokenizer_wasm_failed');
    }
    tiktokenGlue.__wbg_set_wasm(instance.exports);

    let encoder;
    try {
        encoder = new tiktokenGlue.Tiktoken(config.bpeRanks, config.specialTokens, config.patStr);
    } catch (error) {
        if (error && error.code) throw error;
        throw errorWithCode('tokenizer_init_failed', 'tokenizer_init_failed');
    }
    let disposed = false;

    function assertReady() {
        if (disposed) throw errorWithCode('tokenizer_disposed', 'tokenizer_disposed');
    }

    return {
        tokenizer: LOCAL_TOKENIZER,
        encode(text) {
            assertReady();
            if (typeof text !== 'string') throw new TypeError('text must be a string');
            return Array.from(encoder.encode_ordinary(text));
        },
        countText(text) {
            assertReady();
            if (typeof text !== 'string') throw new TypeError('text must be a string');
            return encoder.encode_ordinary(text).length;
        },
        countTexts(texts) {
            assertReady();
            if (!Array.isArray(texts)) throw new TypeError('texts must be an array');
            return texts.map((text) => {
                if (typeof text !== 'string') throw new TypeError('text must be a string');
                return encoder.encode_ordinary(text).length;
            });
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            try {
                encoder.free();
            } catch {
                // Best-effort cleanup only.
            }
        },
    };
}

/**
 * Load the sole vendored encoding (module-level singleton per realm).
 *
 * The tiktoken wasm-bindgen glue stores a single wasm instance, so a second
 * successful load in the same realm would overwrite the first engine's wasm
 * exports. The first load promise is therefore shared by all callers; a failed
 * first load clears the slot so the next call can retry.
 *
 * @param {{
 *   loadAsset?: (relativePath: string) => Promise<Uint8Array|ArrayBuffer>|Uint8Array|ArrayBuffer,
 *   verifyChecksums?: boolean,
 * }} [options]
 */
export function loadTokenizerEngine(options) {
    if (sharedEnginePromise === null) {
        const opts = options && typeof options === 'object' ? options : {};
        sharedEnginePromise = createTokenizerEngine(opts).catch((error) => {
            sharedEnginePromise = null;
            throw error;
        });
    }
    return sharedEnginePromise;
}

function validCounts(counts, expectedLength) {
    return Array.isArray(counts)
        && counts.length === expectedLength
        && counts.every((count) => Number.isInteger(count) && count >= 0);
}

/**
 * Normalize a local counter result to `{ok:true, count(s)}` or
 * `{ok:false, reason}`. Accepts a raw engine (array return) or a worker client
 * (`{ok, counts}`).
 */
export async function countTextsWith(counter, texts) {
    if (!counter || typeof counter.countTexts !== 'function' || !Array.isArray(texts)) {
        return { ok: false, reason: 'tokenizer_unavailable' };
    }
    try {
        const result = await counter.countTexts(texts);
        if (Array.isArray(result)) {
            return validCounts(result, texts.length)
                ? { ok: true, counts: result.slice() }
                : { ok: false, reason: 'tokenizer_invalid_response' };
        }
        if (result && result.ok === true && validCounts(result.counts, texts.length)) {
            return { ok: true, counts: result.counts.slice() };
        }
        if (result && result.ok === false) {
            return {
                ok: false,
                reason: typeof result.reason === 'string' && result.reason.length > 0
                    ? result.reason
                    : 'tokenizer_unavailable',
            };
        }
        return { ok: false, reason: 'tokenizer_invalid_response' };
    } catch (error) {
        if (error && typeof error.code === 'string' && error.code.length > 0) {
            return { ok: false, reason: error.code };
        }
        return { ok: false, reason: 'tokenizer_unavailable' };
    }
}

/**
 * Browser Web Worker client for tokenizer-worker.mjs. The worker is created
 * lazily on the first count. In environments without Worker, calls return
 * `{ok:false, reason:'tokenizer_unavailable'}` instead of falling back to any
 * other tokenizer. A fatal worker initialization failure terminates and clears
 * the worker so the next count builds a fresh worker realm.
 */
export function createWorkerTokenizer(options) {
    const opts = options && typeof options === 'object' ? options : {};
    let worker = null;
    let nextId = 1;
    const pending = new Map();

    function settleAll(reason) {
        for (const resolve of pending.values()) resolve({ ok: false, reason });
        pending.clear();
    }

    function resetWorker(reason) {
        const old = worker;
        worker = null;
        settleAll(reason);
        try {
            if (old && typeof old.terminate === 'function') old.terminate();
        } catch {
            // ignore
        }
    }

    function attach(nextWorker) {
        worker = nextWorker;
        const onMessage = (event) => {
            const data = event && event.data;
            if (!data || typeof data !== 'object') return;
            const resolve = pending.get(data.id);
            if (!resolve) return;
            pending.delete(data.id);
            if (data.ok === true && Array.isArray(data.counts)) {
                resolve({ ok: true, counts: data.counts });
                return;
            }
            const reason = typeof data.reason === 'string' && data.reason.length > 0
                ? data.reason
                : 'tokenizer_unavailable';
            resolve({ ok: false, reason });
            if (reason === 'tokenizer_init_failed' || reason === 'tokenizer_wasm_failed') {
                resetWorker(reason);
            }
        };
        const onError = () => {
            if (worker !== nextWorker) return;
            resetWorker('tokenizer_unavailable');
        };
        if (typeof worker.addEventListener === 'function') {
            worker.addEventListener('message', onMessage);
            worker.addEventListener('error', onError);
        } else {
            worker.onmessage = onMessage;
            worker.onerror = onError;
        }
    }

    function ensureWorker() {
        if (worker) return worker;
        if (typeof opts.workerFactory === 'function') {
            attach(opts.workerFactory());
            return worker;
        }
        if (typeof Worker === 'function' && typeof URL === 'function') {
            attach(new Worker(new URL('./tokenizer-worker.mjs', import.meta.url), { type: 'module' }));
            return worker;
        }
        throw errorWithCode('tokenizer_unavailable', 'tokenizer_unavailable');
    }

    return {
        tokenizer: LOCAL_TOKENIZER,
        countTexts(texts) {
            if (!Array.isArray(texts)) {
                return Promise.resolve({ ok: false, reason: 'input_invalid' });
            }
            let active;
            try {
                active = ensureWorker();
            } catch {
                return Promise.resolve({ ok: false, reason: 'tokenizer_unavailable' });
            }
            const id = nextId;
            nextId += 1;
            return new Promise((resolve) => {
                pending.set(id, resolve);
                try {
                    active.postMessage({ id, type: 'count', texts });
                } catch {
                    pending.delete(id);
                    resolve({ ok: false, reason: 'tokenizer_unavailable' });
                }
            });
        },
        dispose() {
            resetWorker('tokenizer_unavailable');
        },
    };
}

let sharedWorkerTokenizer = null;

export function getDefaultTokenizerClient() {
    if (sharedWorkerTokenizer === null) sharedWorkerTokenizer = createWorkerTokenizer();
    return sharedWorkerTokenizer;
}

// Exported for tests to construct deterministic small fixtures.
export function textBytes(text) {
    if (typeof text !== 'string') throw new TypeError('text must be a string');
    return UTF8_ENCODER.encode(text);
}

export { LOCAL_TOKENIZER };
