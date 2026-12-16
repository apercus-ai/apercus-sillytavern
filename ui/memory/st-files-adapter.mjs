/**
 * SillyTavern user-files adapter for the audit ledger.
 *
 * Implements the text-oriented fileApi expected by audit-store.mjs:
 *   upload({ fileName, text }) -> { ok, path } | { ok:false, reason }
 *   read({ fileName }) -> { ok, text } | { ok:false, reason }
 *   remove({ fileName }) -> { ok } | { ok:false, reason }
 *
 * Verified against SillyTavern 1.17.0 source:
 * - POST /api/files/upload with JSON { name, data: base64 } returns { path },
 *   where path is `user/files/<name>` relative to the user root.
 * - POST /api/files/delete with JSON { path } requires the path to resolve
 *   under the user's files dir, so it must be `user/files/<name>`.
 * - GET /user/files/<name> serves the file from the user's files directory.
 *
 * Request headers are never stored or returned; failures carry only a status
 * or a short reason, never the upstream body.
 */

const FILE_NAME_RE = /^[a-zA-Z0-9_\-.]+$/;

function validFileName(fileName) {
    return typeof fileName === 'string'
        && FILE_NAME_RE.test(fileName)
        && !fileName.startsWith('.');
}

function defaultBase64Encode(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    const chunk = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
    }
    return btoa(binary);
}

/**
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   getRequestHeaders?: () => Record<string, string>,
 *   base64Encode?: (text: string) => string
 * }} [input]
 */
export function createStFilesAdapter(input = {}) {
    if (!input || typeof input !== 'object') throw new TypeError('input_invalid');
    const fetchImpl = input.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
    const getRequestHeaders = input.getRequestHeaders ?? (() => ({}));
    if (typeof getRequestHeaders !== 'function') throw new TypeError('getRequestHeaders_invalid');
    // The real entrypoint must pass ST's getRequestHeaders() so the CSRF
    // token is present; without it the POSTs honestly fail server-side.
    // A throwing provider degrades to no extra headers, never to invented
    // credentials. Content-Type is always set for these JSON calls.
    const requestHeaders = () => {
        let provided = {};
        try {
            const value = getRequestHeaders();
            if (value && typeof value === 'object' && !Array.isArray(value)) provided = value;
        } catch {
            provided = {};
        }
        return { ...provided, 'Content-Type': 'application/json' };
    };
    const base64Encode = input.base64Encode ?? defaultBase64Encode;
    if (typeof base64Encode !== 'function') throw new TypeError('base64Encode_invalid');

    return {
        async upload({ fileName, text } = {}) {
            if (!validFileName(fileName)) return { ok: false, reason: 'invalid_filename' };
            if (typeof text !== 'string') return { ok: false, reason: 'invalid_text' };
            let response;
            try {
                response = await fetchImpl('/api/files/upload', {
                    method: 'POST',
                    headers: requestHeaders(),
                    body: JSON.stringify({ name: fileName, data: base64Encode(text) }),
                });
            } catch {
                return { ok: false, reason: 'network_error' };
            }
            if (!response || response.ok !== true) {
                return { ok: false, reason: `http_${response?.status ?? 'unknown'}` };
            }
            let payload;
            try {
                payload = await response.json();
            } catch {
                return { ok: false, reason: 'response_invalid' };
            }
            if (!payload || typeof payload.path !== 'string') {
                return { ok: false, reason: 'response_invalid' };
            }
            return { ok: true, path: payload.path };
        },

        async read({ fileName } = {}) {
            if (!validFileName(fileName)) return { ok: false, reason: 'invalid_filename' };
            let response;
            try {
                response = await fetchImpl(`/user/files/${encodeURIComponent(fileName)}`, {
                    method: 'GET',
                    headers: requestHeaders(),
                });
            } catch {
                return { ok: false, reason: 'network_error' };
            }
            if (!response || response.ok !== true) {
                if (response?.status === 404) return { ok: false, reason: 'not_found' };
                return { ok: false, reason: `http_${response?.status ?? 'unknown'}` };
            }
            try {
                return { ok: true, text: await response.text() };
            } catch {
                return { ok: false, reason: 'response_invalid' };
            }
        },

        async remove({ fileName } = {}) {
            if (!validFileName(fileName)) return { ok: false, reason: 'invalid_filename' };
            let response;
            try {
                response = await fetchImpl('/api/files/delete', {
                    method: 'POST',
                    headers: requestHeaders(),
                    body: JSON.stringify({ path: `user/files/${fileName}` }),
                });
            } catch {
                return { ok: false, reason: 'network_error' };
            }
            if (!response || response.ok !== true) {
                if (response?.status === 404) return { ok: false, reason: 'not_found' };
                return { ok: false, reason: `http_${response?.status ?? 'unknown'}` };
            }
            return { ok: true };
        },
    };
}
