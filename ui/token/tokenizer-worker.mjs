/**
 * Web Worker entry for the vendored local tokenizer.
 *
 * Protocol: `{id, type:'count', texts:string[]}` ->
 * `{id, ok:true, counts:number[]}` or `{id, ok:false, reason}`.
 * The worker loads the fixed vendored assets relative to this module; it
 * never downloads remote tokenizers, never reads ST state and never returns
 * input text.
 */

import { loadTokenizerEngine } from './tokenizer-engine.mjs';

function reasonFromError(error) {
    if (error && typeof error.code === 'string' && error.code.length > 0) return error.code;
    if (error && typeof error.message === 'string' && error.message.startsWith('tokenizer_')) {
        return error.message;
    }
    return 'tokenizer_unavailable';
}

export function createTokenizerWorkerHandler(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const createEngine = typeof opts.createEngine === 'function'
        ? opts.createEngine
        : loadTokenizerEngine;
    let engine = null;
    let enginePromise = null;

    async function getEngine() {
        if (engine) return engine;
        if (!enginePromise) {
            enginePromise = Promise.resolve()
                .then(() => createEngine())
                .then((loaded) => {
                    engine = loaded;
                    return loaded;
                })
                .catch((error) => {
                    enginePromise = null;
                    throw error;
                });
        }
        return enginePromise;
    }

    return {
        async handleMessage(data) {
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                return { ok: false, reason: 'input_invalid' };
            }
            const id = data.id;
            if (data.type !== 'count') return { id, ok: false, reason: 'input_invalid' };
            if (!Array.isArray(data.texts) || !data.texts.every((text) => typeof text === 'string')) {
                return { id, ok: false, reason: 'input_invalid' };
            }
            try {
                const active = await getEngine();
                const counts = active.countTexts(data.texts);
                if (!Array.isArray(counts) || counts.length !== data.texts.length
                    || !counts.every((count) => Number.isInteger(count) && count >= 0)) {
                    return { id, ok: false, reason: 'tokenizer_invalid_response' };
                }
                return { id, ok: true, counts: counts.slice() };
            } catch (error) {
                return { id, ok: false, reason: reasonFromError(error) };
            }
        },
        dispose() {
            if (engine && typeof engine.dispose === 'function') {
                try {
                    engine.dispose();
                } catch {
                    // ignore cleanup failure
                }
            }
            engine = null;
            enginePromise = null;
        },
    };
}

const isWorkerScope = typeof self !== 'undefined'
    && typeof self.postMessage === 'function'
    && typeof window === 'undefined';

if (isWorkerScope) {
    const handler = createTokenizerWorkerHandler();
    self.onmessage = async (event) => {
        const data = event ? event.data : null;
        if (!data || typeof data !== 'object' || data.id === undefined) return;
        const response = await handler.handleMessage(data);
        self.postMessage(response);
    };
}
