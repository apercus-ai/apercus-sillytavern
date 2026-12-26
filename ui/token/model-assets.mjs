/**
 * Static local tokenizer asset metadata (docs/memory-retrieval.md §5.3–5.4,
 * docs/api/api.md memory-1).
 *
 * One vendored encoding only: @dqbd/tiktoken@1.0.22 lite WASM + o200k_base
 * ranks. No generic tokenizer loader, no runtime download, no
 * fromPretrained. Model ids come from the official model_to_encoding.json
 * shipped with the vendored package; a model not present there may still use
 * the asset for rough previews, but never for `exact` text or budget gates.
 */

export const LOCAL_TOKENIZER = Object.freeze({
    id: 'o200k_base',
    family: 'tiktoken',
    encoding: 'o200k_base',
    version: '1',
});

export const TOKENIZER_ASSET_FILES = Object.freeze({
    wasm: './vendor/tiktoken/tiktoken_bg.wasm',
    glue: './vendor/tiktoken/tiktoken_bg.mjs',
    encoder: './vendor/tiktoken/o200k_base.json',
    modelMap: './vendor/tiktoken/model_to_encoding.json',
    manifest: './vendor/tiktoken/ASSETS.json',
    license: './vendor/tiktoken/LICENSE',
});

export const TOKENIZER_ASSET_SHA256 = Object.freeze({
    wasm: '870fa4e0d8fe30a02b4703b2c4e24e7a8d99dcf6a1e8416c14b239f52a2eed55',
    glue: 'eebed1618f6cd2a9c1be475c698eebcac369c8bcff52206804b98ca67068b9c5',
    encoder: 'df53e1a5f146e33a1b144d12ad9d685ee1b54dbc8b0950791ed45c933b119dc1',
    modelMap: '87a2d4e048ed2ebda0fee92a841b3527849574791bff16083c342a8b8f60688a',
});

// model_to_encoding.json entries whose encoding is o200k_base
// (@dqbd/tiktoken@1.0.22). Kept as a literal list so browser ESM needs no
// JSON import; test/tokenizer-assets.test.js verifies it against the
// vendored model_to_encoding.json checksum and contents.
export const OFFICIAL_O200K_MODELS = Object.freeze([
    'chatgpt-4o-latest',
    'gpt-4.1',
    'gpt-4.1-2025-04-14',
    'gpt-4.1-mini',
    'gpt-4.1-mini-2025-04-14',
    'gpt-4.1-nano',
    'gpt-4.1-nano-2025-04-14',
    'gpt-4.5-preview',
    'gpt-4.5-preview-2025-02-27',
    'gpt-4o',
    'gpt-4o-2024-05-13',
    'gpt-4o-2024-08-06',
    'gpt-4o-2024-11-20',
    'gpt-4o-audio-preview',
    'gpt-4o-audio-preview-2024-10-01',
    'gpt-4o-audio-preview-2024-12-17',
    'gpt-4o-mini',
    'gpt-4o-mini-2024-07-18',
    'gpt-4o-mini-audio-preview',
    'gpt-4o-mini-audio-preview-2024-12-17',
    'gpt-4o-mini-realtime-preview',
    'gpt-4o-mini-realtime-preview-2024-12-17',
    'gpt-4o-mini-search-preview',
    'gpt-4o-mini-search-preview-2025-03-11',
    'gpt-4o-realtime',
    'gpt-4o-realtime-preview-2024-10-01',
    'gpt-4o-realtime-preview-2024-12-17',
    'gpt-4o-search-preview',
    'gpt-4o-search-preview-2025-03-11',
    'gpt-5',
    'gpt-5-2025-08-07',
    'gpt-5-chat-latest',
    'gpt-5-mini',
    'gpt-5-mini-2025-08-07',
    'gpt-5-nano',
    'gpt-5-nano-2025-08-07',
    'o1',
    'o1-2024-12-17',
    'o1-mini',
    'o1-mini-2024-09-12',
    'o1-preview',
    'o1-preview-2024-09-12',
    'o1-pro',
    'o1-pro-2025-03-19',
    'o3',
    'o3-2025-04-16',
    'o3-mini',
    'o3-mini-2025-01-31',
    'o4-mini',
    'o4-mini-2025-04-16',
]);

const O200K_MODEL_SET = new Set(OFFICIAL_O200K_MODELS);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * True only for model ids the vendored official model_to_encoding.json maps
 * to `o200k_base`. Everything else is unverified for local `exact`.
 * @param {unknown} model
 */
export function isConfirmedO200kModel(model) {
    return typeof model === 'string' && O200K_MODEL_SET.has(model);
}

/**
 * Map a model to the single vendored asset. Unknown or unverified models
 * still get the asset for rough previews, with `confirmed: false`.
 * @param {unknown} model
 */
export function resolveModelTokenizer(model) {
    const normalized = typeof model === 'string' ? model : '';
    return Object.freeze({
        model: normalized,
        tokenizer: LOCAL_TOKENIZER,
        confirmed: isConfirmedO200kModel(normalized),
    });
}

/**
 * Exact four-key tokenizer match (docs/api/api.md memory-1).
 * @param {unknown} tokenizer
 * @param {{id:string, family:string, encoding:string, version:string}} expected
 */
export function sameTokenizer(tokenizer, expected) {
    if (!isPlainObject(tokenizer) || !isPlainObject(expected)) return false;
    for (const key of ['id', 'family', 'encoding', 'version']) {
        if (typeof tokenizer[key] !== 'string' || tokenizer[key] !== expected[key]) return false;
    }
    return true;
}

export function isLocalTokenizer(tokenizer) {
    return tokenizerHasExactKeys(tokenizer) && sameTokenizer(tokenizer, LOCAL_TOKENIZER);
}

export function tokenizerHasExactKeys(tokenizer) {
    if (!isPlainObject(tokenizer)) return false;
    const keys = Object.keys(tokenizer);
    if (keys.length !== 4) return false;
    for (const key of ['id', 'family', 'encoding', 'version']) {
        if (!Object.prototype.hasOwnProperty.call(tokenizer, key)) return false;
        if (typeof tokenizer[key] !== 'string') return false;
    }
    return true;
}
