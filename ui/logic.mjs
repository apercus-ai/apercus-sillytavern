/**
 * Pure data and gating logic for the Apercus Gateway SillyTavern extension.
 *
 * This module deliberately has no SillyTavern imports and no side effects so it
 * can be exercised with node:test. Every function returns new values; nothing
 * here writes settings, secrets, or request state.
 *
 * Source contracts:
 * - Gateway catalog fields: docs/api/api.md data-5 (`items[].name`,
 *   `protocol_faces`, `modality`, `capabilities`, optional `classification_name`).
 * - Gateway balance fields: docs/api/api.md query-2 (`permanent_balance`,
 *   `debt`, `weekly_quota`, `weekly_quota_used`, `weekly_quota_remaining`,
 *   `quota_date`, `needs_refresh`, `observed_at`).
 * - ST plugin routes: /api/plugins/apercus-gateway status (v3 state machine),
 *   models, balance, connect, connect/status and logout. Connect responses
 *   carry only status + authorize_url; no credential ever reaches this module.
 */

export const PROTOCOLS = Object.freeze(['chat', 'responses', 'anthropic', 'image', 'tts', 'embedding', 'video']);
export const MODALITIES = Object.freeze(['text', 'image', 'embedding', 'tts', 'video']);
export const STATUS_PROTOCOLS = Object.freeze(['chat', 'anthropic', 'responses']);
export const RELAY_FACES = Object.freeze(['responses', 'anthropic']);
export const RELAY_ORIGIN = 'http://127.0.0.1:17861';
export const RELAY_BASE_BY_FACE = Object.freeze({
    anthropic: `${RELAY_ORIGIN}/anthropic/v1`,
    responses: `${RELAY_ORIGIN}/responses/v1`,
});
export const RELAY_BASE_URLS = Object.freeze(RELAY_FACES.map((face) => RELAY_BASE_BY_FACE[face]));

export const MAX_CATALOG_ITEMS = 500;
// 与服务端上游读取上限（512 KiB）对齐；模型表现等查询响应投影后再到浏览器。
export const MAX_RESPONSE_BYTES = 524288;

const MODEL_MAX_LENGTH = 512;
const DECIMAL_6 = /^\d+\.\d{6}$/;
const QUOTA_DATE = /^\d{4}-\d{2}-\d{2}$/;
const UTC_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** @param {string} value */
function isValidQuotaDate(value) {
    if (!QUOTA_DATE.test(value)) return false;
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year
        && date.getUTCMonth() === month - 1
        && date.getUTCDate() === day;
}

/** @param {unknown} value */
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Normalize one catalog item, keeping only contract fields. Invalid entries
 * return null; no defaults are invented.
 * @param {unknown} item
 */
export function normalizeModelItem(item) {
    if (!isPlainObject(item)) return null;
    if (typeof item.name !== 'string' || item.name.length === 0 || item.name.length > MODEL_MAX_LENGTH) return null;
    const name = item.name;

    if (!Array.isArray(item.protocol_faces)) return null;
    const faces = [];
    for (const face of item.protocol_faces) {
        if (typeof face !== 'string' || !PROTOCOLS.includes(face)) return null;
        if (!faces.includes(face)) faces.push(face);
    }

    if (typeof item.modality !== 'string' || !MODALITIES.includes(item.modality)) return null;
    if (typeof item.capabilities !== 'string') return null;

    let classificationName = null;
    if (Object.hasOwn(item, 'classification_name')) {
        if (!isNonEmptyString(item.classification_name)) return null;
        classificationName = item.classification_name.trim();
    }

    const normalized = {
        name,
        protocol_faces: Object.freeze(faces),
        modality: item.modality,
        capabilities: item.capabilities,
    };
    if (classificationName !== null) {
        normalized.classification_name = classificationName;
    }
    return Object.freeze(normalized);
}

/**
 * Validate the `{ items: [...] }` catalog envelope and drop invalid entries.
 * @param {unknown} payload
 */
export function classifyCatalog(payload) {
    if (!isPlainObject(payload) || !Array.isArray(payload.items)) {
        return { ok: false, reason: 'catalog_envelope_invalid', items: [], invalidCount: 0, truncated: false };
    }
    const items = [];
    let invalidCount = 0;
    let truncated = false;
    for (let index = 0; index < payload.items.length; index += 1) {
        if (items.length >= MAX_CATALOG_ITEMS) {
            truncated = true;
            break;
        }
        const normalized = normalizeModelItem(payload.items[index]);
        if (normalized === null) {
            invalidCount += 1;
            continue;
        }
        items.push(normalized);
    }
    return { ok: true, reason: null, items: Object.freeze(items), invalidCount, truncated };
}

/**
 * Select a protocol face for a model from protocol_faces only.
 * chat wins when present. anthropic is always disabled in this delivery because
 * no verified safe anthropic adapter exists. responses-only, unsupported faces,
 * malformed entries, and empty faces also stay disabled.
 * @param {unknown} rawItem
 */
export function faceForModel(rawItem) {
    const normalized = normalizeModelItem(rawItem);
    if (normalized === null) {
        return { face: null, disabled: true, reason: 'invalid_entry' };
    }
    const faces = normalized.protocol_faces;
    if (faces.includes('chat')) {
        return { face: 'chat', disabled: false, reason: null };
    }
    if (faces.includes('anthropic')) {
        return { face: 'anthropic', disabled: true, reason: 'anthropic_adapter_unavailable' };
    }
    if (faces.includes('responses')) {
        return { face: null, disabled: true, reason: 'responses_not_enabled' };
    }
    return { face: null, disabled: true, reason: 'face_not_enabled' };
}

// v3 /status 状态机（B1 v1.35）：state 四态 + 酒馆侧连接 st_connection。
// connected 恒 false（插件从不代替酒馆报告连接）；「已授权」只在 state
// authorized 时成立，且不等于「已连接」。
export const STATUS_STATES = Object.freeze(['not_connected', 'pending', 'authorized', 'invalid']);
export const ST_CONNECTION_STATES = Object.freeze(['connected', 'unknown']);
export const CONNECT_STATUS_STATES = Object.freeze(['connecting', 'pending', 'authorized', 'invalid']);
export const GATEWAY_HOST = 'gateway.apercus.ai';

function isNonEmptyBoundedString(value, maxLength) {
    return typeof value === 'string' && value.length > 0 && value.length <= maxLength
        && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

/**
 * Validate the plugin status payload (v3). Missing or wrongly typed v3 fields
 * make the status unusable; no protocol is assumed to be available. Legacy
 * display fields are optional but strict when present.
 * @param {unknown} payload
 */
export function parseStatus(payload) {
    if (!isPlainObject(payload)) return { ok: false, reason: 'status_envelope_invalid' };
    if (typeof payload.state !== 'string' || !STATUS_STATES.includes(payload.state)) {
        return { ok: false, reason: 'status_state_invalid' };
    }
    if (payload.reason !== undefined && !isNonEmptyBoundedString(payload.reason, 512)) {
        return { ok: false, reason: 'status_reason_invalid' };
    }
    if (payload.username !== undefined && !isNonEmptyBoundedString(payload.username, 512)) {
        return { ok: false, reason: 'status_username_invalid' };
    }
    if (!isPlainObject(payload.st_connection)
        || typeof payload.st_connection.state !== 'string'
        || !ST_CONNECTION_STATES.includes(payload.st_connection.state)) {
        return { ok: false, reason: 'status_st_connection_invalid' };
    }

    const authAvailable = payload.authAvailable === undefined ? false : payload.authAvailable;
    const connected = payload.connected === undefined ? false : payload.connected;
    if (typeof authAvailable !== 'boolean') return { ok: false, reason: 'status_auth_invalid' };
    if (typeof connected !== 'boolean') return { ok: false, reason: 'status_connected_invalid' };
    const connectPending = payload.connect_pending === undefined ? false : payload.connect_pending;
    if (typeof connectPending !== 'boolean') return { ok: false, reason: 'status_connect_pending_invalid' };
    const localCleared = payload.local_cleared === undefined ? false : payload.local_cleared;
    if (typeof localCleared !== 'boolean') return { ok: false, reason: 'status_local_cleared_invalid' };
    const customCleared = payload.custom_cleared === undefined ? false : payload.custom_cleared;
    if (typeof customCleared !== 'boolean') return { ok: false, reason: 'status_custom_cleared_invalid' };
    const code = payload.code === undefined ? '' : payload.code;
    const message = payload.message === undefined ? '' : payload.message;
    if (typeof code !== 'string') return { ok: false, reason: 'status_code_invalid' };
    if (typeof message !== 'string') return { ok: false, reason: 'status_message_invalid' };
    // 账号代际：老网关不带该字段 → 空串（只用于兼容解析，绝不用于渲染）。
    // 存在但形状不符 → 整个状态判坏，避免半坏的值被当成本次绑定的标识。
    const authGeneration = payload.auth_generation === undefined ? '' : payload.auth_generation;
    if (typeof authGeneration !== 'string' || authGeneration.length > 64) {
        return { ok: false, reason: 'status_generation_invalid' };
    }

    const protocols = {};
    if (payload.protocols !== undefined) {
        if (!isPlainObject(payload.protocols)) return { ok: false, reason: 'status_protocols_invalid' };
        for (const face of STATUS_PROTOCOLS) {
            if (typeof payload.protocols[face] !== 'boolean') {
                return { ok: false, reason: 'status_protocols_invalid' };
            }
            protocols[face] = payload.protocols[face];
        }
    } else {
        for (const face of STATUS_PROTOCOLS) protocols[face] = false;
    }

    // relay 为可选能力发现字段：缺省视为中继不可用；存在但形状/取值不符
    // 时整包判坏（fail-closed），不能把半坏的 face 列表当成可用面。
    let relay = Object.freeze({
        base_url: RELAY_ORIGIN,
        faces: Object.freeze([]),
        listening: null,
    });
    if (payload.relay !== undefined) {
        if (!isPlainObject(payload.relay)) return { ok: false, reason: 'status_relay_invalid' };
        if (payload.relay.base_url !== RELAY_ORIGIN) {
            return { ok: false, reason: 'status_relay_invalid' };
        }
        if (!Array.isArray(payload.relay.faces)) return { ok: false, reason: 'status_relay_invalid' };
        if (typeof payload.relay.listening !== 'boolean') {
            return { ok: false, reason: 'status_relay_invalid' };
        }
        const faces = [];
        for (const face of payload.relay.faces) {
            if (typeof face !== 'string' || !RELAY_FACES.includes(face) || faces.includes(face)) {
                return { ok: false, reason: 'status_relay_invalid' };
            }
            faces.push(face);
        }
        relay = Object.freeze({
            base_url: RELAY_ORIGIN,
            faces: Object.freeze(faces),
            listening: payload.relay.listening,
        });
    }

    return {
        ok: true,
        value: Object.freeze({
            state: payload.state,
            reason: payload.reason === undefined ? null : payload.reason,
            username: payload.username === undefined ? null : payload.username,
            st_connection: Object.freeze({ state: payload.st_connection.state }),
            authAvailable,
            connected,
            connect_pending: connectPending,
            local_cleared: localCleared,
            custom_cleared: customCleared,
            code,
            message,
            // 空串＝「这次 /status 没给出代际」（老网关或尚未回填），不是错误。
            auth_generation: authGeneration,
            protocols: Object.freeze(protocols),
            relay,
        }),
    };
}

/**
 * 已授权判据（B1）：仅 state === 'authorized'。不代表酒馆已连接。
 * @param {ReturnType<typeof parseStatus>} status
 */
export function isAuthorized(status) {
    return !!(status && status.ok === true && status.value.state === 'authorized');
}

/**
 * Validate GET /connect/status payload（四态 + 可选 username，fail-closed）。
 * @param {unknown} payload
 */
export function parseConnectStatus(payload) {
    if (!isPlainObject(payload)) return { ok: false, reason: 'connect_status_envelope_invalid' };
    if (typeof payload.status !== 'string' || !CONNECT_STATUS_STATES.includes(payload.status)) {
        return { ok: false, reason: 'connect_status_value_invalid' };
    }
    if (payload.username !== undefined && !isNonEmptyBoundedString(payload.username, 512)) {
        return { ok: false, reason: 'connect_status_username_invalid' };
    }
    return {
        ok: true,
        value: Object.freeze({
            status: payload.status,
            username: payload.username === undefined ? null : payload.username,
        }),
    };
}

/**
 * 授权页地址白名单：https + host ∈ 固定网关域 + 无内嵌凭据 + 默认端口。
 * 浏览器打开 authorize_url 前必须过此闸（TLS 校验只覆盖服务端调用）。
 * @param {unknown} value
 */
export function isGatewayAuthorizeUrl(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false;
    let parsed;
    try {
        parsed = new URL(value);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname !== GATEWAY_HOST) return false;
    if (parsed.username.length > 0 || parsed.password.length > 0) return false;
    if (parsed.port !== '' && parsed.port !== '443') return false;
    return true;
}

/**
 * A face is usable only when the plugin says the gateway is connected and that
 * exact face is true.
 * @param {ReturnType<typeof parseStatus>} status
 * @param {string | null} face
 */
export function canUseProtocol(status, face) {
    if (!status || !status.ok || !face || !STATUS_PROTOCOLS.includes(face)) return false;
    return status.value.connected === true && status.value.protocols[face] === true;
}

/**
 * Validate one gateway balance number. Contract values are fixed six-decimal
 * non-negative strings; no numeric conversion is performed.
 * @param {unknown} value
 */
export function isBalanceDecimal(value) {
    return typeof value === 'string' && DECIMAL_6.test(value);
}

/**
 * BILL-08 整数字符串校验（H/K）：非负十进制整数字符串、不经浮点、≤ MaxInt64
 * （9223372036854775807）。非字符串/空串/小数/符号/指数/超限一律 null
 * （fail-closed → UI 显"未知"）；BigInt 包 try/catch，极端长输入抛错也按 null。
 * @param {unknown} value
 * @returns {string | null}
 */
export function parsePenaltyIntegerString(value) {
    if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
    try {
        if (BigInt(value) > 9223372036854775807n) return null;
    } catch {
        return null;
    }
    return value;
}

/**
 * Validate the gateway balance payload without deriving, merging, or rounding
 * any value. The gateway contract uses `weekly_quota*` (v1.63+), requires
 * `wallet_source` / `wallet_stale`, and requires the two BILL-08 columns
 * (`penalty_input_threshold` / `penalty_multiplier`). The UI still degrades
 * malformed H/K to null ("未知") instead of rejecting the whole snapshot, so a
 * display bug never hides the separately-validated balance rows.
 * @param {unknown} payload
 */
export function parseBalance(payload) {
    if (!isPlainObject(payload)) return { ok: false, reason: 'balance_envelope_invalid' };
    const decimalFields = [
        'permanent_balance',
        'debt',
        'weekly_quota',
        'weekly_quota_used',
        'weekly_quota_remaining',
    ];
    for (const field of decimalFields) {
        if (!isBalanceDecimal(payload[field])) {
            return { ok: false, reason: `balance_${field}_invalid` };
        }
    }
    if (payload.quota_date !== null && !(typeof payload.quota_date === 'string' && isValidQuotaDate(payload.quota_date))) {
        return { ok: false, reason: 'balance_quota_date_invalid' };
    }
    if (typeof payload.needs_refresh !== 'boolean') return { ok: false, reason: 'balance_needs_refresh_invalid' };
    if (payload.wallet_source !== 'pass') return { ok: false, reason: 'balance_wallet_source_invalid' };
    if (typeof payload.wallet_stale !== 'boolean') return { ok: false, reason: 'balance_wallet_stale_invalid' };
    if (typeof payload.observed_at !== 'string' || !UTC_DATE_TIME.test(payload.observed_at) || Number.isNaN(Date.parse(payload.observed_at))) {
        return { ok: false, reason: 'balance_observed_at_invalid' };
    }

    return {
        ok: true,
        value: Object.freeze({
            permanent_balance: payload.permanent_balance,
            debt: payload.debt,
            weekly_quota: payload.weekly_quota,
            weekly_quota_used: payload.weekly_quota_used,
            weekly_quota_remaining: payload.weekly_quota_remaining,
            quota_date: payload.quota_date,
            needs_refresh: payload.needs_refresh,
            wallet_source: payload.wallet_source,
            wallet_stale: payload.wallet_stale,
            observed_at: payload.observed_at,
            penalty_input_threshold: parsePenaltyIntegerString(payload.penalty_input_threshold),
            // BILL-08：K 的契约下限是 1000，且规范写法为四位以上、首位非零。
            penalty_multiplier: typeof payload.penalty_multiplier === 'string'
                && /^[1-9][0-9]{3,}$/.test(payload.penalty_multiplier)
                ? parsePenaltyIntegerString(payload.penalty_multiplier)
                : null,
        }),
    };
}

/**
 * 门户账单页（查额度与发放状态）。固定网关 host，与授权页同源校验口径；
 * 只作展示入口，不携带任何凭据（门户登录在浏览器里完成）。
 */
export const PORTAL_BILLING_URL = 'https://gateway.apercus.ai/portal/billing';

/**
 * Build the display rows for a parsed balance. Weekly remaining, permanent
 * balance, and debt remain separate strings. Under pass authority
 * (`wallet_stale=true`) the gateway stops maintaining the ledger fields
 * (`permanent_balance` / `debt` / `weekly_quota_*` / `quota_date`), so this
 * panel never renders them as usable balance: it shows the live effective
 * quota tier (`weekly_quota`, same source as `/me`
 * `effective_benefits.weekly_quota`) and points the user at the portal for
 * remaining/grant state. A `needs_refresh` legacy snapshot keeps the raw
 * values with a warning. `penalty` carries parsed H/K (string|null): null
 * renders as "未知"; K is display-only (no client-side surcharge math).
 * @param {ReturnType<typeof parseBalance>['value']} balance
 */
export function balanceRows(balance) {
    const stale = balance.wallet_stale === true;
    if (stale) {
        return {
            rows: [
                // 档位是实时生效权益；不是剩余，也不用于准入判断。
                { key: 'weekly_quota', label: '周额度档位（生效权益）', value: balance.weekly_quota },
                { key: 'wallet_detail', label: '本周剩余 / 余额 / 欠额', value: '请到门户查看' },
            ],
            penalty: {
                threshold: typeof balance.penalty_input_threshold === 'string' ? balance.penalty_input_threshold : null,
                multiplier: typeof balance.penalty_multiplier === 'string' ? balance.penalty_multiplier : null,
            },
            warning: '通行证是账权权威：旧钱包的剩余/余额/账周字段已停止维护，本面板不推算可用余额。额度发放与剩余以门户账单为准。',
            quotaDate: '未知',
            observedAt: balance.observed_at,
            portalLink: PORTAL_BILLING_URL,
        };
    }
    return {
        rows: [
            { key: 'weekly_quota_remaining', label: '本周剩余', value: balance.weekly_quota_remaining },
            { key: 'permanent_balance', label: '长期余额', value: balance.permanent_balance },
            { key: 'debt', label: '欠额', value: balance.debt },
        ],
        penalty: {
            threshold: typeof balance.penalty_input_threshold === 'string' ? balance.penalty_input_threshold : null,
            multiplier: typeof balance.penalty_multiplier === 'string' ? balance.penalty_multiplier : null,
        },
        warning: balance.needs_refresh
            ? '账本待刷新：当前账周不是本周，以下数值不是本周可调用余额。'
            : null,
        quotaDate: balance.quota_date,
        observedAt: balance.observed_at,
        portalLink: null,
    };
}

/**
 * View model for one catalog row. There is no active native adapter, so a row
 * is enabled only when protocol_faces and status agree and a verified adapter
 * exists; no such adapter exists in this delivery.
 * @param {unknown} rawItem
 * @param {ReturnType<typeof parseStatus>} status
 */
export function rowView(rawItem, status) {
    const item = normalizeModelItem(rawItem);
    if (item === null) {
        return { name: null, face: null, modality: null, classification: null, disabled: true, reason: 'invalid_entry' };
    }
    const face = faceForModel(item);
    const base = {
        name: item.name,
        face: face.face,
        modality: item.modality,
        classification: item.classification_name ?? null,
        disabled: true,
        reason: null,
    };
    if (!status || !status.ok) return { ...base, reason: 'status_unavailable' };
    if (face.disabled) return { ...base, reason: face.reason };
    if (!canUseProtocol(status, face.face)) return { ...base, reason: 'protocol_not_connected' };
    return { ...base, reason: 'adapter_unavailable' };
}

// ===== B3 key / 模型选择与计量（纯逻辑；DOM/事件/ST API 在 ui/index.js）=====

// ST 1.17.0 源码核实：Custom 源请求 URL = custom_url + '/chat/completions'
// （src/endpoints/backends/chat-completions.js: `endpointUrl = `${apiUrl}/chat/completions``）。
// 因此 custom_url 必须是数据面 base（含 /v1、不含 /chat/completions 后缀）。
export const GATEWAY_CUSTOM_BASE_URL = 'https://api.apercus.ai/v1';

/**
 * B3 目录行（查询面 /models 的线形状：{name, protocol_faces, 可选 modality/
 * capabilities/classification_name}）严格归一化。与旧目录 normalizeModelItem
 * 的差别：modality/capabilities 可选（/me/models 是 /v1/models 投影，不保证
 * 携带目录四要素），但 protocol_faces 必须存在且取值域合法。
 * @param {unknown} item
 */
export function normalizeModelChoice(item) {
    if (!isPlainObject(item)) return null;
    if (typeof item.name !== 'string' || item.name.length === 0 || item.name.length > MODEL_MAX_LENGTH) return null;
    if (!Array.isArray(item.protocol_faces)) return null;
    const faces = [];
    for (const face of item.protocol_faces) {
        if (typeof face !== 'string' || !PROTOCOLS.includes(face)) return null;
        if (!faces.includes(face)) faces.push(face);
    }
    let modality = null;
    if (item.modality !== undefined) {
        if (typeof item.modality !== 'string' || !MODALITIES.includes(item.modality)) return null;
        modality = item.modality;
    }
    let capabilities = null;
    if (item.capabilities !== undefined) {
        if (typeof item.capabilities !== 'string') return null;
        capabilities = item.capabilities;
    }
    let classificationName = null;
    if (Object.hasOwn(item, 'classification_name')) {
        if (!isNonEmptyString(item.classification_name)) return null;
        classificationName = item.classification_name.trim();
    }

    const normalized = {
        name: item.name,
        protocol_faces: Object.freeze(faces),
    };
    if (modality !== null) normalized.modality = modality;
    if (capabilities !== null) normalized.capabilities = capabilities;
    if (classificationName !== null) normalized.classification_name = classificationName;
    return Object.freeze(normalized);
}

/**
 * Validate the `{items:[...]}` model-selection envelope; invalid entries are
 * dropped (same tolerance as the legacy catalog view). No defaults invented.
 * @param {unknown} payload
 */
export function classifyModelChoices(payload) {
    if (!isPlainObject(payload) || !Array.isArray(payload.items)) {
        return { ok: false, reason: 'models_envelope_invalid', items: [], invalidCount: 0, truncated: false };
    }
    const items = [];
    let invalidCount = 0;
    let truncated = false;
    for (let index = 0; index < payload.items.length; index += 1) {
        if (items.length >= MAX_CATALOG_ITEMS) {
            truncated = true;
            break;
        }
        const normalized = normalizeModelChoice(payload.items[index]);
        if (normalized === null) {
            invalidCount += 1;
            continue;
        }
        items.push(normalized);
    }
    return { ok: true, reason: null, items: Object.freeze(items), invalidCount, truncated };
}

/**
 * A model is selectable only when the account is authorized and the model
 * advertises the chat protocol face. "Selectable" never means "connectable":
 * the tavern still owns the connection result.
 * @param {unknown} rawItem
 * @param {unknown} bound
 */
export function isModelSelectable(rawItem, bound) {
    if (bound !== true) return false;
    const item = normalizeModelChoice(rawItem);
    if (item === null) return false;
    return item.protocol_faces.includes('chat');
}

/**
 * 协议面选择公式（docs/three-protocol-send.md §4.1/§4.10）：
 * protocol_faces 含 chat → chat（不依赖中继）；否则取 protocol_faces 与
 * status.relay.faces 的交集，优先级 chat > responses > anthropic。
 * 模型声明了非 chat 面但中继不可用/未验证时保持禁用。
 * @param {unknown} rawItem
 * @param {ReturnType<typeof parseStatus>} status
 */
export function faceForModelChoice(rawItem, status) {
    const item = normalizeModelChoice(rawItem);
    if (item === null) return { face: null, disabled: true, reason: 'invalid_entry' };
    if (item.protocol_faces.includes('chat')) {
        return { face: 'chat', disabled: false, reason: null };
    }
    const relayFaces = status && status.ok === true && status.value && status.value.relay
        && Array.isArray(status.value.relay.faces)
        ? status.value.relay.faces
        : [];
    for (const face of RELAY_FACES) {
        if (item.protocol_faces.includes(face) && relayFaces.includes(face)) {
            return { face, disabled: false, reason: null };
        }
    }
    const declared = RELAY_FACES.find((face) => item.protocol_faces.includes(face));
    if (declared) return { face: declared, disabled: true, reason: `${declared}_not_available` };
    return { face: null, disabled: true, reason: 'face_not_enabled' };
}

/** @param {unknown} rawItem @param {unknown} bound @param {ReturnType<typeof parseStatus>} status */
export function isModelSelectableWithRelay(rawItem, bound, status) {
    if (bound !== true) return false;
    return !faceForModelChoice(rawItem, status).disabled;
}

export function relayBaseUrlForFace(face) {
    return typeof face === 'string' && Object.hasOwn(RELAY_BASE_BY_FACE, face)
        ? RELAY_BASE_BY_FACE[face]
        : null;
}

/** 精确匹配插件写入的固定 relay base URL（不含尾斜杠/其他路径/端口）。 */
export function isPluginRelayCustomUrl(value) {
    return typeof value === 'string' && RELAY_BASE_URLS.includes(value);
}

export function faceForRelayBaseUrl(value) {
    for (const face of RELAY_FACES) {
        if (RELAY_BASE_BY_FACE[face] === value) return face;
    }
    return null;
}

/** 校验 /apply-model 非 chat prepare 响应（服务端求值，浏览器只核对固定常量）。 */
export function validateRelayPrepareResult(payload, expectedModel, status, expectedAttemptId) {
    if (!isPlainObject(payload) || payload.status !== 'prepared') {
        return { ok: false, reason: 'prepare_response_invalid' };
    }
    if (payload.model !== expectedModel || typeof expectedModel !== 'string' || expectedModel.length === 0) {
        return { ok: false, reason: 'prepare_model_mismatch' };
    }
    if (typeof payload.face !== 'string' || !RELAY_FACES.includes(payload.face)) {
        return { ok: false, reason: 'prepare_face_invalid' };
    }
    const baseUrl = relayBaseUrlForFace(payload.face);
    if (payload.base_url !== baseUrl) return { ok: false, reason: 'prepare_base_url_invalid' };
    if (typeof payload.attempt_id !== 'string'
        || !/^[A-Za-z0-9_-]{1,128}$/.test(payload.attempt_id)) {
        return { ok: false, reason: 'prepare_attempt_invalid' };
    }
    if (typeof expectedAttemptId === 'string' && expectedAttemptId.length > 0
        && payload.attempt_id !== expectedAttemptId) {
        return { ok: false, reason: 'prepare_attempt_mismatch' };
    }
    if (!isPlainObject(payload.settings_snapshot)
        || typeof payload.settings_snapshot.custom_url !== 'string'
        || typeof payload.settings_snapshot.custom_model !== 'string') {
        return { ok: false, reason: 'prepare_settings_snapshot_invalid' };
    }
    if (!isModelSelectableWithRelay({ name: expectedModel, protocol_faces: [payload.face] }, true, status)) {
        return { ok: false, reason: 'prepare_face_unavailable' };
    }
    return {
        ok: true,
        face: payload.face,
        baseUrl,
        attemptId: payload.attempt_id,
        settingsSnapshot: {
            customUrl: payload.settings_snapshot.custom_url,
            customModel: payload.settings_snapshot.custom_model,
        },
    };
}

/** 校验 /relay-sync 成功响应。 */
export function validateRelaySyncResult(payload, expectedFace) {
    if (!isPlainObject(payload) || payload.status !== 'synced') {
        return { ok: false, reason: 'sync_response_invalid' };
    }
    if (payload.face !== expectedFace || typeof expectedFace !== 'string' || !RELAY_FACES.includes(expectedFace)) {
        return { ok: false, reason: 'sync_face_mismatch' };
    }
    const baseUrl = relayBaseUrlForFace(expectedFace);
    if (payload.base_url !== baseUrl) return { ok: false, reason: 'sync_base_url_invalid' };
    return { ok: true, face: expectedFace, baseUrl };
}

// 模型表现（plugin /model-health 的六键投影）。与模型目录一样严格校验，但
// 这里整包失败而不是跳过坏条目：成功率不能因单个坏字段变成推测数字。
const HEALTH_SUCCESS_RATE = /^(0\.\d{2}|1\.00)$/;

function healthSuccessRate(value) {
    if (value === null) return '未知';
    // 两位小数已经过 HEALTH_SUCCESS_RATE 校验，直接切掉小数位，避免浮点。
    return `${value === '1.00' ? 100 : Number(value.slice(2))}%`;
}

function healthObservedAt(value) {
    if (value === null) return '—';
    const date = new Date(Date.parse(value));
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    const hours = String(date.getUTCHours()).padStart(2, '0');
    const minutes = String(date.getUTCMinutes()).padStart(2, '0');
    return `${month}-${day} ${hours}:${minutes}`;
}

/**
 * Validate the `{items:[{name,success_rate,sample_count,ttft_ms_p50,tps_p50,
 * last_observed_at}]}` plugin response and map it to frozen display rows.
 * Extra gateway/server keys are ignored; missing or malformed required keys
 * reject the whole payload. The optional auth_generation is handled by the
 * caller (state generation guard), not by this display projection.
 * @param {unknown} payload
 */
export function modelHealthView(payload) {
    if (!isPlainObject(payload) || !Array.isArray(payload.items)) {
        return { ok: false, reason: 'model_health_envelope_invalid' };
    }
    if (payload.items.length > MAX_CATALOG_ITEMS) {
        return { ok: false, reason: 'model_health_items_too_many' };
    }
    const rows = [];
    for (const item of payload.items) {
        if (!isPlainObject(item)) return { ok: false, reason: 'model_health_item_invalid' };
        if (!isNonEmptyBoundedString(item.name, MODEL_MAX_LENGTH)) {
            return { ok: false, reason: 'model_health_name_invalid' };
        }
        if (item.success_rate !== null
            && (typeof item.success_rate !== 'string' || !HEALTH_SUCCESS_RATE.test(item.success_rate))) {
            return { ok: false, reason: 'model_health_success_rate_invalid' };
        }
        if (!Number.isSafeInteger(item.sample_count) || item.sample_count < 0) {
            return { ok: false, reason: 'model_health_sample_count_invalid' };
        }
        if (item.ttft_ms_p50 !== null && !isNonNegativeSafeInteger(item.ttft_ms_p50)) {
            return { ok: false, reason: 'model_health_ttft_ms_p50_invalid' };
        }
        if (item.tps_p50 !== null
            && (typeof item.tps_p50 !== 'number' || !Number.isFinite(item.tps_p50) || item.tps_p50 < 0)) {
            return { ok: false, reason: 'model_health_tps_p50_invalid' };
        }
        if (item.last_observed_at !== null
            && (typeof item.last_observed_at !== 'string' || item.last_observed_at.length === 0
                || item.last_observed_at.length > 64
                || Number.isNaN(Date.parse(item.last_observed_at)))) {
            return { ok: false, reason: 'model_health_last_observed_at_invalid' };
        }
        rows.push(Object.freeze({
            name: item.name,
            successRate: healthSuccessRate(item.success_rate),
            sampleCount: String(item.sample_count),
            ttftMsP50: item.ttft_ms_p50 === null ? '—' : String(item.ttft_ms_p50),
            tpsP50: item.tps_p50 === null ? '—' : String(item.tps_p50),
            lastObservedAt: healthObservedAt(item.last_observed_at),
        }));
    }
    return { ok: true, value: Object.freeze({ items: Object.freeze(rows) }) };
}

/**
 * B3 key 列表视图（脱敏）：只认 {keys:[{id,name,masked,status}]}。任何明文
 * key 形态字段（key/secret/plaintext）出现即整包拒绝；输出只含四个展示字段。
 * v1 恒一把：第一把标记 current（网关契约 v1 的 id 固定 default）。
 * @param {unknown} payload
 */
export function keyListView(payload) {
    if (!isPlainObject(payload) || !Array.isArray(payload.keys)) {
        return { ok: false, reason: 'keys_envelope_invalid', keys: [], currentId: null };
    }
    const keys = [];
    for (const item of payload.keys) {
        if (!isPlainObject(item)) return { ok: false, reason: 'keys_item_invalid', keys: [], currentId: null };
        if (Object.hasOwn(item, 'key') || Object.hasOwn(item, 'secret')
            || Object.hasOwn(item, 'plaintext')) {
            return { ok: false, reason: 'keys_plaintext_rejected', keys: [], currentId: null };
        }
        const fields = {};
        for (const field of ['id', 'name', 'masked', 'status']) {
            if (!isNonEmptyBoundedString(item[field], 512)) {
                return { ok: false, reason: `keys_${field}_invalid`, keys: [], currentId: null };
            }
            fields[field] = item[field];
        }
        keys.push(Object.freeze({ ...fields, current: keys.length === 0 }));
    }
    return {
        ok: true,
        reason: null,
        keys: Object.freeze(keys),
        currentId: keys.length > 0 ? keys[0].id : null,
    };
}

/**
 * 阈值色带：used/threshold 任一非正整数 → null（不着色）。ratio = used/threshold：
 * >=1 → danger、>=0.9 → warn、否则 ok。threshold 也接受十进制整数字符串（H
 * 的原字符串）：经 BigInt 精确比较，绝不经 Number() 浮点；0.9 带等价于
 * 10×used >= 9×threshold。阈值 0 不比色。
 * @param {unknown} usedTokens
 * @param {unknown} threshold
 * @returns {'ok' | 'warn' | 'danger' | null}
 */
export function penaltyBand(usedTokens, threshold) {
    if (!Number.isInteger(usedTokens) || usedTokens <= 0) return null;
    if (typeof threshold === 'string') {
        const parsed = parsePenaltyIntegerString(threshold);
        if (parsed === null) return null;
        const thresholdBig = BigInt(parsed);
        if (thresholdBig <= 0n) return null;
        const usedBig = BigInt(usedTokens);
        if (usedBig >= thresholdBig) return 'danger';
        if (usedBig * 10n >= thresholdBig * 9n) return 'warn';
        return 'ok';
    }
    if (!Number.isInteger(threshold) || threshold <= 0) return null;
    const ratio = usedTokens / threshold;
    if (ratio >= 1) return 'danger';
    if (ratio >= 0.9) return 'warn';
    return 'ok';
}

/**
 * Chat 补全的提示预算 = openai_max_context - openai_max_tokens（ST 1.17.0
 * script.js:5867/5892 口径）。两值必须是非负整数；上下文缺失/非法/结果
 * ≤0 → null（预算未知，UI 显“未知”并回退 maxContext）。若运行时暴露
 * getMaxPromptTokens，UI 侧优先使用它（未核对具体 ST 版本）。
 * @param {unknown} settings
 * @returns {number | null}
 */
export function promptBudgetFromSettings(settings) {
    if (!isPlainObject(settings)) return null;
    const context = settings.openai_max_context;
    const maxTokens = settings.openai_max_tokens;
    if (!Number.isInteger(context) || context <= 0) return null;
    if (!Number.isInteger(maxTokens) || maxTokens < 0) return null;
    const budget = context - maxTokens;
    return budget > 0 ? budget : null;
}

/**
 * max_tokens 建议值能否应用：只有已知预算且 floor < 预算才允许写入。
 * 预算未知（null）时 fail-closed 不写——否则无法证明不会产生负的提示预算。
 * @param {unknown} floor
 * @param {unknown} budget
 */
export function maxTokensFitsBudget(floor, budget) {
    if (!Number.isInteger(floor) || floor <= 0) return false;
    if (!Number.isInteger(budget) || budget <= 0) return false;
    return floor < budget;
}

/**
 * ST 在线状态（ctx.onlineStatus）→ 三态。ST 1.17.0 口径（script.js:600/7053-7057、
 * 4304）：初值 'no_connection'；任何非空字符串（模型名、'Connected'、状态提示等）
 * 都表示已有后端连接。故只把 'no_connection' 视为未连接，非空字符串视为已连接，
 * 其余/缺失 → unknown。插件绝不自行宣称“已连接”。
 * @param {unknown} onlineStatus
 * @returns {'connected' | 'disconnected' | 'unknown'}
 */
export function stConnectionState(onlineStatus) {
    if (typeof onlineStatus !== 'string' || onlineStatus.length === 0) return 'unknown';
    if (onlineStatus === 'no_connection') return 'disconnected';
    return 'connected';
}

/**
 * 活动 custom_url 是否指向非网关域（F11 运行时清理触发条件）。G3：与
 * isGatewayCustomTarget 同口径的严格判定——只有“https + host 恰为固定数据面域
 * + 默认端口 + 无 userinfo”才算网关目标；其余可解析 URL（http、非默认端口、
 * 带 userinfo、其他 host）一律视为非网关并触发清理。空值（undefined/null/'')
 * 不触发。
 *
 * I1：恶意预设可把 custom_url 写成数组/对象/数字（ST 原样赋给 oai_settings，
 * 模板字符串后变成第三方 URL），而 string-only 判定会把这类值当成“不是非网关”
 * 从而绕过清理钩子。无法证明是网关即按非网关处理：已定义且非字符串的值一律
 * 返回 true（清理幂等、只删插件归属 key）；字符串仍走严格 URL 判定。
 *
 * J3：已定义非空的字符串若无法被 URL 解析（相对/畸形形态，如
 * '//attacker.example/v1'、'\\host'、'///host'），同样无法证明是网关，按
 * 非网关返回 true（fail-safe 清理），而不是静默跳过。
 * @param {unknown} value
 */
export function isNonGatewayCustomUrl(value) {
    if (value === undefined || value === null || value === '') return false;
    if (typeof value !== 'string') return true;
    // 插件自有固定 relay 目标是合法目标：生成前/预设切换清理不得误删 relay
    // credential；离开目标由 /release-custom-key 与预设钩子显式处理。
    if (isPluginRelayCustomUrl(value)) return false;
    let url;
    try {
        url = new URL(value);
    } catch {
        return true;
    }
    if (url.protocol !== 'https:') return true;
    if (url.hostname !== GATEWAY_DATA_HOST) return true;
    if (url.port !== '' && url.port !== '443') return true;
    if (url.username.length > 0 || url.password.length > 0) return true;
    return false;
}

/**
 * H1：ST 1.17.0 `OAI_PRESET_CHANGED_BEFORE` payload（{preset, settings,
 * settingsToUpdate}）→ 即将应用的 custom_url。ST 只在
 * bind_preset_to_connection 为真时应用连接类字段；settingsToUpdate 是
 * key → [selector, setting, isCheckbox, isConnection] 映射，不含 custom_url
 * 时该字段不会被应用。无法确认将应用时返回 currentUrl（不触发清理）。
 *
 * I1：预设里的 custom_url 已定义且非空（含数组/对象/数字）时返回原始值，
 * 不再回退 currentUrl——否则非字符串值会被 string-only 判定当成“未变更”，
 * 三条清理钩子全部绕过。是否触发清理由 isNonGatewayCustomUrl 判定（无法
 * 证明是网关即按非网关处理）。
 * @param {unknown} payload
 * @param {unknown} currentUrl
 */
export function pendingPresetCustomUrl(payload, currentUrl) {
    if (!isPlainObject(payload)) return currentUrl;
    const preset = payload.preset;
    if (!isPlainObject(preset)) return currentUrl;
    if (preset.custom_url === undefined || preset.custom_url === null || preset.custom_url === '') {
        return currentUrl;
    }
    const settings = isPlainObject(payload.settings) ? payload.settings : null;
    // ST 口径：连接类预设字段仅在 bind_preset_to_connection 时应用。
    if (settings && settings.bind_preset_to_connection === false) return currentUrl;
    const settingsToUpdate = payload.settingsToUpdate;
    if (isPlainObject(settingsToUpdate) && !Object.hasOwn(settingsToUpdate, 'custom_url')) {
        return currentUrl;
    }
    return preset.custom_url;
}

/**
 * /apply-model 失败后的回滚判定（F10）：只有“服务端明确拒绝”才回滚
 * custom_url/custom_model——4xx（含 409 not_connected、429、422）或已知的预写
 * 失败 custom_source_write_failed（502）。status 0/超时/其他 5xx 属结果不确定，
 * 保留网关 URL（宁可让用户重试或退出登录清理，也不回滚到可能已泄漏 key 的
 * 第三方 URL）。
 * @param {unknown} status
 * @param {unknown} code
 */
export function shouldRollbackApplyModel(status, code) {
    if (!Number.isInteger(status) || status === 0) return false;
    if (status >= 400 && status < 500) return true;
    return code === 'custom_source_write_failed';
}

/**
 * 上下文计量视图：两者都是非负整数 → {used,max,ratio}；任一缺失 →
 * {used,max,ratio:null}（缺失侧为 null → UI 显"未知"）。max=0 时比率不可算，
 * ratio 恒 null（fail-closed）。
 * @param {unknown} usedTokens
 * @param {unknown} maxTokens
 */
export function contextMeterView(usedTokens, maxTokens) {
    const used = Number.isInteger(usedTokens) && usedTokens >= 0 ? usedTokens : null;
    const max = Number.isInteger(maxTokens) && maxTokens >= 0 ? maxTokens : null;
    if (used === null || max === null || max === 0) {
        return { used, max, ratio: null };
    }
    return { used, max, ratio: used / max };
}

/**
 * 计数聚合：把消息数组的文本字段拼接成单个字符串供 getTokenCountAsync 计数
 * （ST 1.17.0 的 getTokenCountAsync 只接受字符串，喂对象数组会静默返回 0）。
 * 逐条取指定文本字段（非字符串条目跳过），按换行拼接；没有任何文本 → null。
 * @param {unknown} messages
 * @param {string} textField
 * @returns {string | null}
 */
export function joinMessageText(messages, textField) {
    if (!Array.isArray(messages) || messages.length === 0) return null;
    if (typeof textField !== 'string' || textField.length === 0) return null;
    const parts = [];
    for (const message of messages) {
        if (message !== null && typeof message === 'object'
            && typeof message[textField] === 'string' && message[textField].length > 0) {
            parts.push(message[textField]);
        }
    }
    if (parts.length === 0) return null;
    return parts.join('\n');
}

// ===== B2 防截断分节（纯逻辑；DOM/事件/存储都在 ui/index.js）=====
//
// 2026-12-19 规格修订：插件只负责“喂单”——一次出题（同时出节名单与分层）、
// 结构层指纹、三道闸注入、守卫与面板状态。硬防截断在网关；本模块不提供任何
// 回退/默认名单，预设变化也不调模型。
//
// 缓存形如 extensionSettings.apercusGateway.sectionsCache[存放键] =
// { sections, layers, presetName, lastUsedAt }。存放键通常是结构层指纹；同一
// 指纹被多个预设共用时改用 `${结构层指纹}\u0000${预设名}`，预设之间互不覆盖。
// 只存节名单与分层（明文、非敏感），登录凭据与 key 绝不进 extensionSettings。

// 2026-12-19 修订：一次 /plan 同时出节名单与分层。设置段 ≤8000 字符，整段
// 提示词 ≤32768 字符且 JSON 转义后 ≤60KiB（/plan 体上限 64KiB，留转义余量）。
export const ANTITRUNC_SETTINGS_INPUT_MAX_CHARS = 8000;
export const ANTITRUNC_PLAN_PROMPT_MAX_CHARS = 32768;
export const ANTITRUNC_PLAN_PROMPT_MAX_ESCAPED_BYTES = 60 * 1024;
export const ANTITRUNC_CACHE_NAMESPACE = 'apercusGateway';
export const ANTITRUNC_BODY_FLAG = 'apercus_antitrunc';
export const ANTITRUNC_BODY_SECTIONS = 'apercus_antitrunc_sections';
// 注入时并入本次请求副本 custom_exclude_body 的顶层键（ST Custom 源在发出
// 前按该清单删键）：脚本/酒馆助手声明的工具在网关看不到。
export const ANTITRUNC_EXCLUDE_KEYS = Object.freeze([
    'tools',
    'tool_choice',
    'response_format',
    'json_schema',
    'functions',
    'function_call',
]);
export const ANTITRUNC_COST_HINT = '生成节名单与分层需要一次模型调用，将消耗少量额度。';
export const GATEWAY_DATA_HOST = 'api.apercus.ai';

export const ANTITRUNC_STATE = Object.freeze({
    NOT_GENERATED: '未生成',
    VALID: '有效',
    STALE: '过期',
    FAILED: '生成失败',
    GUARDED: '守卫警告',
});

const ANTITRUNC_STATE_MESSAGES = Object.freeze({
    [ANTITRUNC_STATE.NOT_GENERATED]: '尚未生成节名单。',
    [ANTITRUNC_STATE.VALID]: '节名单有效，注入就绪。',
    [ANTITRUNC_STATE.STALE]: '预设结构已变动，点击重新生成；生成前防截断暂停。',
    [ANTITRUNC_STATE.FAILED]: '生成失败，点击重试。',
    [ANTITRUNC_STATE.GUARDED]: '防截断不生效：检测到网关放弃集字段。',
});

// 守卫文案按 reason 显示具体字段：工具类字段已由插件并入
// custom_exclude_body 剥离，不再作为拦截条件；只剩 n 与 messages。
const ANTITRUNC_GUARD_FIELD_LABELS = Object.freeze({
    n: 'n（候选数）不为 1',
    messages: 'messages（消息）缺失或为空',
});

/**
 * 从守卫 reason 里取出字段名（antitrunc_guard_<field>）；不匹配返回 null。
 * @param {unknown} reason
 */
export function antitruncGuardField(reason) {
    const prefix = 'antitrunc_guard_';
    if (typeof reason !== 'string' || !reason.startsWith(prefix)) return null;
    const field = reason.slice(prefix.length);
    return field.length > 0 ? field : null;
}

/**
 * 守卫文案：按具体字段说明哪一项触发网关放弃集。未知 reason 使用通用文案。
 * @param {unknown} reason
 */
export function antitruncGuardMessage(reason) {
    if (reason === 'antitrunc_settings_invalid') {
        return '防截断不生效：请求设置无法识别。';
    }
    const field = antitruncGuardField(reason);
    const label = field !== null && Object.hasOwn(ANTITRUNC_GUARD_FIELD_LABELS, field)
        ? ANTITRUNC_GUARD_FIELD_LABELS[field]
        : '网关放弃集字段';
    return `防截断不生效：检测到 ${label}。`;
}

const SECTION_MIN_COUNT = 2;
const SECTION_MAX_COUNT = 16;
const SECTION_MAX_BYTES = 64;
const SECTION_ENCODER = new TextEncoder();
const PRESET_GLOBAL_ORDER_ID = 100001;

// 一次出题提示词：plugin-batch.md B2 节 2026-12-19 修订版逐字。固定说明之
// 后依次拼设置段（原样序列化，prompts / prompt_order 不重复放）与编号条目
// 清单；两段各有字符预算，整段另受字符与转义字节双上限约束。
const ANTITRUNC_PLAN_PROMPT_HEAD = '你是分节配置器。你的输出会作为节名单交给网关：网关把单次回复\n'
    + '按清单拆成多节，逐节生成、逐节交付给用户（每节约 800–1000 字），\n'
    + '使长回复不被截断、用户也无需等整篇写完。\n'
    + '\n'
    + '依据该预设做两件事：\n'
    + '- 节名单：节数按预设对单次回复体量的要求估算——总字数除以每节约\n'
    + '  900 字、向上取整，预设要求的固定部件（总结、选项等）计入总长；\n'
    + '  节名描述该节承担的写作任务（铺垫、推进、收束一类），不写具体剧情\n'
    + '  与专名——保持通用，预设内容小幅调整时名单依然适用；按叙事顺序\n'
    + '  排列，覆盖从开场到收束。\n'
    + '- 条目分层：对下面条目清单（含已关闭的）逐条判断——修改或开关该\n'
    + '  条目之后，现有的节名单是否需要重新规划？需要 → structural；\n'
    + '  不需要 → content。（典型 structural：约定回复组成/固定部件、长度、\n'
    + '  思考步骤、输出格式的条目。）\n'
    + '\n'
    + '只输出 JSON。layers 的键＝条目编号，值只能是 structural 或 content；\n'
    + '只需列出判为 content 的条目，未列出的按 structural 处理：\n'
    + '{"sections":["节名1","节名2"],"layers":{"3":"content","17":"content"}}\n'
    + '\n';

const ANTITRUNC_SETTINGS_INPUT_HEAD = `预设设置（原样，可能被截断，≤${ANTITRUNC_SETTINGS_INPUT_MAX_CHARS} 字符，截断处以〔已截断〕标记）：\n"""\n`;
const ANTITRUNC_SETTINGS_INPUT_TAIL = '\n"""\n\n';
const ANTITRUNC_ENTRIES_INPUT_HEAD = '条目清单（含已关闭；方括号里是条目编号；启用条目优先保留；放不下的\n'
    + '条目不列出，截断处以〔已截断〕标记）：\n"""\n';
const ANTITRUNC_ENTRIES_INPUT_TAIL = '\n"""';

export const ANTITRUNC_TRUNCATED_MARK = '〔已截断〕';

/** @param {unknown} value */
function setOwn(target, key, value) {
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
    });
}

// ---- 预设条目模型（依据 SillyTavern 1.17.0 预设结构）----
//
// ST chat-completion 预设（preset-manager.js:getCompletionPresetByName 返回的
// 预设文件对象）：
//   prompts: [{ identifier, name, content?, marker?, system_prompt?, role }]
//   prompt_order: [{ character_id, order: [{ identifier, enabled }] }]
// 全局顺序槽的 character_id 是 100001（openai.js setupChatCompletionPromptManager
// 的 promptOrder.dummyId）。执行顺序由 prompt_order 决定，不是 prompts 数组
// 顺序：条目按全局槽 order 的实际顺序构建（identifier 为稳定键），只保留
// order 里出现的条目。形态不符/缺字段/悬空 identifier/重复一律返回空数组
// （fail-closed）。

/**
 * 按 ST 全局 prompt_order 的执行顺序返回条目；identifier 一并保留用于指纹。
 * @param {unknown} presetJson
 * @returns {Array<{identifier: string, name: string, content: string, enabled: boolean}>}
 */
export function presetEntries(presetJson) {
    if (!isPlainObject(presetJson)) return [];
    const prompts = presetJson.prompts;
    const orderList = presetJson.prompt_order;
    if (!Array.isArray(prompts) || prompts.length === 0) return [];
    if (!Array.isArray(orderList)) return [];

    const promptById = new Map();
    for (const prompt of prompts) {
        if (!isPlainObject(prompt)) return [];
        if (typeof prompt.identifier !== 'string' || prompt.identifier.length === 0) return [];
        if (promptById.has(prompt.identifier)) return [];
        if (typeof prompt.name !== 'string' || prompt.name.length === 0) return [];
        if (prompt.content !== undefined && typeof prompt.content !== 'string') return [];
        promptById.set(prompt.identifier, {
            name: prompt.name,
            content: typeof prompt.content === 'string' ? prompt.content : '',
        });
    }

    let globalOrder = null;
    for (const item of orderList) {
        if (!isPlainObject(item)) continue;
        if (String(item.character_id) === String(PRESET_GLOBAL_ORDER_ID)) {
            globalOrder = item;
            break;
        }
    }
    if (globalOrder === null || !Array.isArray(globalOrder.order)) return [];

    const entries = [];
    const seenIds = new Set();
    for (const ref of globalOrder.order) {
        if (!isPlainObject(ref)) return [];
        if (typeof ref.identifier !== 'string' || ref.identifier.length === 0) return [];
        if (typeof ref.enabled !== 'boolean') return [];
        if (seenIds.has(ref.identifier)) return [];
        const prompt = promptById.get(ref.identifier);
        // 悬空 identifier（order 指向不存在的 prompt）属形态漂移：fail-closed。
        if (!prompt) return [];
        seenIds.add(ref.identifier);
        entries.push({
            identifier: ref.identifier,
            name: prompt.name,
            content: prompt.content,
            enabled: ref.enabled,
        });
    }
    return entries;
}

// ---- 一次出题提示词构建器 ----

// 稳定下标＝条目在 entries（过滤后的全部条目，含已关闭）里的位置，layers
// 持久化与提示词编号都用它，开关条目之间不漂移。条目清单把启用条目排在前
// （预算截断时优先保留启用条目），但每行仍标自己的稳定下标。
function layersEntryList(entries) {
    const list = [];
    if (!Array.isArray(entries)) return list;
    for (const entry of entries) {
        if (isPlainObject(entry)) list.push(entry);
    }
    return list;
}

function layersPriorityOrder(list) {
    const enabled = [];
    const disabled = [];
    for (let index = 0; index < list.length; index += 1) {
        if (list[index].enabled === true) enabled.push(index);
        else disabled.push(index);
    }
    return enabled.concat(disabled);
}

// prompts / prompt_order 不放进设置段：条目在下面原样列出，重复放只会挤占预算。
// 其余预设设置原样序列化：不脱敏、不按键筛选——发什么由用户的预设决定，插件
// 不替用户挑（产品负责人 2026-12-19 / 2026-12-24 决定；README 已披露会发往
// api.apercus.ai）。
function serializePresetSettings(presetJson) {
    if (!isPlainObject(presetJson)) return '';
    const settings = {};
    for (const [key, value] of Object.entries(presetJson)) {
        if (key === 'prompts' || key === 'prompt_order') continue;
        setOwn(settings, key, value);
    }
    try {
        const serialized = JSON.stringify(settings);
        return typeof serialized === 'string' ? serialized : '';
    } catch {
        return '';
    }
}

function escapedUtf8Bytes(text) {
    return SECTION_ENCODER.encode(JSON.stringify(text)).length;
}

// 编号条目清单：每行 `[稳定下标]（启用/关闭）名称：内容`，启用条目在前。
// 放不下的条目不列出并标〔已截断〕；返回截断条目稳定下标，解析时强制
// structural（模型看不到的条目不能给出 content）。
function buildEntryList(entries, maxChars) {
    const list = layersEntryList(entries);
    const order = layersPriorityOrder(list);
    const lines = [];
    const truncatedIndexes = [];
    let used = 0;
    let truncated = false;
    for (let position = 0; position < order.length; position += 1) {
        const stableIndex = order[position];
        const entry = list[stableIndex];
        const name = typeof entry.name === 'string' ? entry.name : '';
        const content = typeof entry.content === 'string' ? entry.content : '';
        const flag = entry.enabled === true ? '启用' : '关闭';
        const line = `[${stableIndex}]（${flag}）${name}：${content}\n`;
        if (used + line.length <= maxChars) {
            lines.push(line);
            used += line.length;
            continue;
        }
        truncated = true;
        for (let rest = position; rest < order.length; rest += 1) {
            truncatedIndexes.push(order[rest]);
        }
        break;
    }
    if (truncated && used + ANTITRUNC_TRUNCATED_MARK.length <= maxChars) {
        lines.push(ANTITRUNC_TRUNCATED_MARK);
    }
    return { body: lines.join('').replace(/\n$/, ''), truncatedIndexes };
}

function assemblePlanPrompt(settings, entriesBody) {
    return ANTITRUNC_PLAN_PROMPT_HEAD
        + ANTITRUNC_SETTINGS_INPUT_HEAD + settings + ANTITRUNC_SETTINGS_INPUT_TAIL
        + ANTITRUNC_ENTRIES_INPUT_HEAD + entriesBody + ANTITRUNC_ENTRIES_INPUT_TAIL;
}

/**
 * 一次出题的完整提示词：固定说明＋预设设置（原样，≤8000 字符）＋编号条目
 * 清单。整段 ≤32768 字符且 JSON 转义后 ≤60KiB（两个上限取先到的）：条目
 * 清单的字符预算按剩余空间算，超出字节上限时二分收缩条目预算（启用条目
 * 优先保留）。返回 prompt 与 truncatedIndexes（透传给 parsePlan）。
 * @param {unknown} presetJson
 * @param {unknown} entries
 */
export function buildPlanPrompt(presetJson, entries) {
    const rawSettings = serializePresetSettings(presetJson);
    let settings = rawSettings;
    if (rawSettings.length > ANTITRUNC_SETTINGS_INPUT_MAX_CHARS) {
        // UTF-16 硬切不能切在代理对中间：切点是高代理项时回退一位，避免把孤立
        // 代理项发给上游。
        let cut = ANTITRUNC_SETTINGS_INPUT_MAX_CHARS;
        const last = rawSettings.charCodeAt(cut - 1);
        if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
        settings = rawSettings.slice(0, cut) + ANTITRUNC_TRUNCATED_MARK;
    }
    const fixedChars = assemblePlanPrompt(settings, '').length;
    const charBudget = Math.max(0, ANTITRUNC_PLAN_PROMPT_MAX_CHARS - fixedChars);
    const fits = (budget) => escapedUtf8Bytes(
        assemblePlanPrompt(settings, buildEntryList(entries, budget).body),
    ) <= ANTITRUNC_PLAN_PROMPT_MAX_ESCAPED_BYTES;
    let low = 0;
    let high = charBudget;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (fits(mid)) low = mid;
        else high = mid - 1;
    }
    const listed = buildEntryList(entries, low);
    return {
        prompt: assemblePlanPrompt(settings, listed.body),
        truncatedIndexes: listed.truncatedIndexes,
    };
}

// ---- 校验器 / layers 解析 ----

/** 剥掉 ``` 或 ~~~ 围栏（含语言标记行）；无围栏时原样返回（仅 trim）。 */
export function stripCodeFence(text) {
    if (typeof text !== 'string') return '';
    let value = text.trim();
    let fence = null;
    if (value.startsWith('```')) fence = '```';
    else if (value.startsWith('~~~')) fence = '~~~';
    if (fence === null) return value;
    value = value.slice(fence.length);
    const firstNewline = value.indexOf('\n');
    if (firstNewline !== -1) {
        value = value.slice(firstNewline + 1);
    }
    const closing = value.lastIndexOf(fence);
    if (closing !== -1) {
        value = value.slice(0, closing);
    }
    return value.trim();
}

/**
 * 缓存/注入用名单校验：2~16 项、无重名、逐项已 trim、非空、单项 ≤64 UTF-8 字节。
 * @param {unknown} value
 */
export function isValidSectionList(value) {
    if (!Array.isArray(value)) return false;
    if (value.length < SECTION_MIN_COUNT || value.length > SECTION_MAX_COUNT) return false;
    const seen = new Set();
    for (const item of value) {
        if (typeof item !== 'string') return false;
        const trimmed = item.trim();
        if (trimmed.length === 0 || trimmed !== item) return false;
        if (SECTION_ENCODER.encode(trimmed).length > SECTION_MAX_BYTES) return false;
        if (seen.has(trimmed)) return false;
        seen.add(trimmed);
    }
    return true;
}

/**
 * 已解析 JSON 值的 sections 校验：sections 数组 → 逐项 string、trim、去空 →
 * 契约校验（有效项 ≥2、≤16、无重名、单项 ≤64 字节）。
 * @param {unknown} parsed
 */
function validateParsedSections(parsed) {
    if (!isPlainObject(parsed) || !Array.isArray(parsed.sections)) {
        return { ok: false, reason: 'sections_shape_invalid', sections: [] };
    }
    const sections = [];
    const seen = new Set();
    for (const item of parsed.sections) {
        if (typeof item !== 'string') {
            return { ok: false, reason: 'sections_item_invalid', sections: [] };
        }
        const trimmed = item.trim();
        if (trimmed.length === 0) continue;
        if (SECTION_ENCODER.encode(trimmed).length > SECTION_MAX_BYTES) {
            return { ok: false, reason: 'sections_item_too_long', sections: [] };
        }
        if (seen.has(trimmed)) {
            return { ok: false, reason: 'sections_duplicate', sections: [] };
        }
        seen.add(trimmed);
        sections.push(trimmed);
    }
    if (sections.length < SECTION_MIN_COUNT) {
        return { ok: false, reason: 'sections_too_few', sections: [] };
    }
    if (sections.length > SECTION_MAX_COUNT) {
        return { ok: false, reason: 'sections_too_many', sections: [] };
    }
    return { ok: true, reason: null, sections };
}

/**
 * layers 归一化（编号制）：键＝条目稳定下标（见 presetEntries）。只有字面
 * 'content' 判为内容层；未列出、值非法、编号越界/非法、被输入截断的条目
 * 一律 structural（保守取向：漏提醒是事故、多提醒只是烦一下）。
 * @param {unknown} raw
 * @param {unknown} entries
 * @param {unknown} [truncatedIndexes]
 */
function normalizeLayers(raw, entries, truncatedIndexes) {
    const list = layersEntryList(entries);
    const truncated = new Set();
    if (Array.isArray(truncatedIndexes)) {
        for (const index of truncatedIndexes) {
            if (Number.isInteger(index) && index >= 0) truncated.add(index);
        }
    }
    const layers = {};
    for (let index = 0; index < list.length; index += 1) {
        const key = String(index);
        const value = !truncated.has(index) && isPlainObject(raw) && Object.hasOwn(raw, key)
            ? raw[key]
            : undefined;
        setOwn(layers, key, value === 'content' ? 'content' : 'structural');
    }
    return layers;
}

/**
 * 一次出题响应解析：剥围栏 → JSON.parse。sections 走完整契约校验（见
 * validateParsedSections：逐项 string、trim、去空，有效项 ≥2、≤16、无重名、
 * 单项 ≤64 字节）；layers 必须是普通对象。会报错的只有三种：JSON 解析失败、
 * sections 不合约、layers 缺失或不是对象。layers 的值非法、编号越界、
 * 条目没列出都按 structural，不报错。无回退名单、无默认名单。
 * @param {unknown} text
 * @param {unknown} entries
 * @param {{truncatedIndexes?: number[]}} [options]
 */
export function parsePlan(text, entries, options) {
    if (typeof text !== 'string') {
        return { ok: false, reason: 'sections_not_text', sections: [], layers: {} };
    }
    const stripped = stripCodeFence(text);
    if (stripped.length === 0) {
        return { ok: false, reason: 'sections_empty', sections: [], layers: {} };
    }
    // 只解析一次：sections 复用同一份已解析值的契约校验，layers 从它取。
    let parsed;
    try {
        parsed = JSON.parse(stripped);
    } catch {
        return { ok: false, reason: 'sections_json_invalid', sections: [], layers: {} };
    }
    const sections = validateParsedSections(parsed);
    if (!sections.ok) {
        return { ok: false, reason: sections.reason, sections: [], layers: {} };
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.layers)) {
        return { ok: false, reason: 'layers_shape_invalid', sections: [], layers: {} };
    }
    const truncatedIndexes = isPlainObject(options) && Array.isArray(options.truncatedIndexes)
        ? options.truncatedIndexes
        : [];
    return {
        ok: true,
        reason: null,
        sections: sections.sections,
        layers: normalizeLayers(parsed.layers, entries, truncatedIndexes),
    };
}

// ---- 指纹（结构层）----

function entryDigestPart(entry) {
    // identifier 是 ST prompt_order 的稳定键；数组顺序即执行顺序。两者一起入
    // 指纹：仅拖动 prompt_order 顺序（名称/内容不变）也必须使结构层指纹变化。
    // 名称/长度前缀防止 (name='a', content='bc') 与 (name='ab', content='c') 撞哈希。
    const identifier = typeof entry.identifier === 'string' ? entry.identifier : '';
    return `${identifier.length}:${identifier}|${entry.name.length}:${entry.name}${entry.content.length}:${entry.content}`;
}

async function sha256Hex(text) {
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (!subtle || typeof subtle.digest !== 'function') return null;
    try {
        const digest = await subtle.digest('SHA-256', SECTION_ENCODER.encode(text));
        return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    } catch {
        return null;
    }
}

/**
 * 结构层指纹：哈希（启用中 ∩ structural）条目的名称＋内容。缓存查找时用它
 * 复核条目自己的 layers 对当前条目是否仍成立，也用于判断面板是否提醒重新
 * 生成。层按条目编号查（编号＝entries 过滤后数组下标，开关条目不改变编号）；
 * 缺失/非法标注、重名条目未标注的项一律按 structural。
 * @param {unknown} entries
 * @param {unknown} layers
 * @returns {Promise<string | null>}
 */
export async function structuralFingerprint(entries, layers) {
    if (!Array.isArray(entries)) return null;
    const list = layersEntryList(entries);
    for (let index = 0; index < list.length; index += 1) {
        const entry = list[index];
        if (typeof entry.name !== 'string' || typeof entry.content !== 'string'
            || typeof entry.enabled !== 'boolean') {
            return null;
        }
    }
    const parts = [];
    for (let index = 0; index < list.length; index += 1) {
        const entry = list[index];
        if (entry.enabled !== true) continue;
        const key = String(index);
        const layer = isPlainObject(layers) && Object.hasOwn(layers, key)
            ? layers[key]
            : undefined;
        if (layer === 'content') continue;
        parts.push(entryDigestPart(entry));
    }
    return sha256Hex(parts.join('\n'));
}

// ---- 守卫矩阵 ----

// 2026-12-19 修订后，工具类字段（tools / tool_choice / functions /
// function_call / response_format / json_schema）由插件并入本次请求副本的
// custom_exclude_body 剥离，到不了网关，不再作为拦截条件。只剩 api.md v1.32
// 放弃集里插件不剥离的两项：n 存在且非字面 1、messages 缺失·非数组·空。

/**
 * 检查打包完的请求形态。命中 → ok:false + reason。
 * n 必须字面 1 或缺席。messages 默认必须存在且为非空数组（对齐 api.md 放弃集：
 * 缺失/非数组/空都触发）；合并体检查传 {requireMessages:false}，此时仅
 * “存在但非法”才触发。
 * @param {unknown} settings
 * @param {{requireMessages?: boolean}} [options]
 */
export function checkAntitruncGuards(settings, options) {
    if (!isPlainObject(settings)) {
        return { ok: false, reason: 'antitrunc_settings_invalid' };
    }
    if (settings.n !== undefined && settings.n !== 1) {
        return { ok: false, reason: 'antitrunc_guard_n' };
    }
    const requireMessages = !(isPlainObject(options) && options.requireMessages === false);
    if (requireMessages) {
        if (!Array.isArray(settings.messages) || settings.messages.length === 0) {
            return { ok: false, reason: 'antitrunc_guard_messages' };
        }
    } else if (Object.hasOwn(settings, 'messages')
        && (!Array.isArray(settings.messages) || settings.messages.length === 0)) {
        return { ok: false, reason: 'antitrunc_guard_messages' };
    }
    return { ok: true, reason: null };
}

// ---- custom_include_body 清理与合并（#452 二轮 H7 / v3 暖审 bug1）----
//
// 两键 apercus_antitrunc / apercus_antitrunc_sections 归插件所有：合并前先
// 清除旧键，再写入本次名单。插件在内存里记住最近一次成功写入的完整 body
// （antitrunc.lastInjectedBody），用于区分“插件旧键”与用户改过的 body。

/** 解析 body 字符串为普通 JSON 对象；空/非法/非对象 → null。 */
function parseBodyObject(bodyString) {
    if (typeof bodyString !== 'string' || bodyString.trim().length === 0) return null;
    let parsed;
    try {
        parsed = JSON.parse(bodyString);
    } catch {
        return null;
    }
    return isPlainObject(parsed) ? parsed : null;
}

/**
 * body 是否为合法 JSON 对象且含有本插件两键之一。
 * @param {unknown} bodyString
 */
export function hasAntitruncKeys(bodyString) {
    const parsed = parseBodyObject(bodyString);
    if (parsed === null) return false;
    return Object.hasOwn(parsed, ANTITRUNC_BODY_FLAG)
        || Object.hasOwn(parsed, ANTITRUNC_BODY_SECTIONS);
}

function stripKeysFromObject(parsed) {
    const out = {};
    let remaining = 0;
    for (const [key, value] of Object.entries(parsed)) {
        if (key === ANTITRUNC_BODY_FLAG || key === ANTITRUNC_BODY_SECTIONS) continue;
        setOwn(out, key, value);
        remaining += 1;
    }
    return { out, remaining };
}

/**
 * 从 body 字符串中删除本插件两键并返回字符串。
 * - 合法 JSON 对象且含插件键 → 删除后重新序列化；删空后返回 ''（空体）。
 * - 合法 JSON 对象但无插件键 / 空串 / 非法 JSON / 非对象 → 原样返回。
 * - __proto__ 用 defineProperty 复制，不触发原型 setter。
 * @param {unknown} bodyString
 */
export function stripAntitruncKeys(bodyString) {
    const parsed = parseBodyObject(bodyString);
    if (parsed === null) return bodyString;
    if (!Object.hasOwn(parsed, ANTITRUNC_BODY_FLAG) && !Object.hasOwn(parsed, ANTITRUNC_BODY_SECTIONS)) {
        return bodyString;
    }
    const { out, remaining } = stripKeysFromObject(parsed);
    return remaining === 0 ? '' : JSON.stringify(out);
}

function jsonValueEqual(a, b) {
    if (a === b) return true;
    if (typeof a !== typeof b) return false;
    if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length) return false;
        for (let index = 0; index < a.length; index += 1) {
            if (!jsonValueEqual(a[index], b[index])) return false;
        }
        return true;
    }
    if (isPlainObject(a)) {
        if (!isPlainObject(b)) return false;
        const keysA = Object.keys(a);
        const keysB = Object.keys(b);
        if (keysA.length !== keysB.length) return false;
        for (const key of keysA) {
            if (!Object.hasOwn(b, key) || !jsonValueEqual(a[key], b[key])) return false;
        }
        return true;
    }
    return false;
}

/**
 * 当前 body 是否恰为插件上次写入的完整字符串（U6 收紧为严格相等）。
 * 只有完全一致时才把两键视为插件自有并清理；用户改过（哪怕只是键序/其他
 * 字段）都按用户内容处理，绝不总 strip 用户同名键。
 * @param {unknown} currentBodyString
 * @param {unknown} lastInjectedBodyString
 */
export function isStaleAntitruncBody(currentBodyString, lastInjectedBodyString) {
    if (typeof currentBodyString !== 'string' || typeof lastInjectedBodyString !== 'string') return false;
    if (!hasAntitruncKeys(currentBodyString)) return false;
    return currentBodyString === lastInjectedBodyString;
}

function hasDesiredAntitruncValues(parsed, sections) {
    if (!isPlainObject(parsed)) return false;
    if (parsed[ANTITRUNC_BODY_FLAG] !== true) return false;
    if (!Array.isArray(parsed[ANTITRUNC_BODY_SECTIONS])) return false;
    return jsonValueEqual(parsed[ANTITRUNC_BODY_SECTIONS], sections);
}

/**
 * 把两键合并进 custom_include_body 的 JSON 字符串。
 * - 仅当 existingBodyString 与 options.lastInjectedBody 完全相等时，才把两键
 *   视为插件自有：先移除再写入本次名单。
 * - 否则若存在同名键且值不同 → 用户优先：不写入、返回
 *   reason='antitrunc_body_user_override'（调用方提示并跳过注入），不得
 *   strip 或改写用户键。同名键值恰好等于本次名单 → 幂等放行、原样返回。
 * - 非空但解析不出 JSON 对象 → 不写入（含 ST 惯用 YAML 写法的情形）。
 * - 空串视为“无用户字段”的默认态，按空对象合并（否则 B2 永远无法首次注入）；
 *   报告将此作为对规格字面“空串不写入”的必要偏离。
 * @param {unknown} existingBodyString
 * @param {unknown} sections
 * @param {{lastInjectedBody?: string | null}} [options]
 */
export function mergeAntitruncBody(existingBodyString, sections, options) {
    if (!isValidSectionList(sections)) {
        return { ok: false, skipped: false, reason: 'antitrunc_sections_invalid', body: existingBodyString };
    }
    const lastInjectedBody = isPlainObject(options) && typeof options.lastInjectedBody === 'string'
        ? options.lastInjectedBody
        : null;
    let existing = {};
    if (typeof existingBodyString === 'string' && existingBodyString.trim().length > 0) {
        const parsed = parseBodyObject(existingBodyString);
        if (parsed === null) {
            return { ok: false, skipped: true, reason: 'antitrunc_body_unparseable', body: existingBodyString };
        }
        const hasKeys = Object.hasOwn(parsed, ANTITRUNC_BODY_FLAG)
            || Object.hasOwn(parsed, ANTITRUNC_BODY_SECTIONS);
        if (hasKeys && existingBodyString !== lastInjectedBody) {
            if (!hasDesiredAntitruncValues(parsed, sections)) {
                return {
                    ok: false,
                    skipped: true,
                    reason: 'antitrunc_body_user_override',
                    body: existingBodyString,
                };
            }
            // 同名键值已经就是本次名单：幂等放行，保留用户格式，不重写。
            // F6：幂等分支同样要对“合并后对象”跑守卫（工具类已剥离，用户
            // body 里可能还有 n/messages 等放弃集字段），守卫失败 → 不注入。
            const guard = checkAntitruncGuards(parsed, { requireMessages: false });
            if (!guard.ok) {
                return { ok: false, skipped: true, reason: guard.reason, body: existingBodyString };
            }
            return { ok: true, skipped: false, reason: null, body: existingBodyString };
        }
        existing = parsed;
    }
    const { out: merged } = stripKeysFromObject(existing);
    setOwn(merged, ANTITRUNC_BODY_FLAG, true);
    setOwn(merged, ANTITRUNC_BODY_SECTIONS, sections.slice());
    // 合并体不是 generate_data：messages 可以有或没有，只有“存在但非法”才触发。
    const guard = checkAntitruncGuards(merged, { requireMessages: false });
    if (!guard.ok) {
        return { ok: false, skipped: true, reason: guard.reason, body: existingBodyString };
    }
    return { ok: true, skipped: false, reason: null, body: JSON.stringify(merged) };
}

// 块式清单项：行首一个 `-`、至少一个空白、键、行尾空白。键必须是普通标量
// （不能以块标量指示符、引号、括号等 YAML 指示符开头，也不能含冒号）。
const EXCLUDE_LIST_ITEM = /^-[ \t]+(\S+)[ \t]*$/;
const EXCLUDE_KEY_UNSUPPORTED_START = /^[>|"'\[\]{}&*!%@#]/;

/**
 * 把工具类顶层键并入 custom_exclude_body（ST 界面约定的 YAML 数组，一行一个
 * 键）。用户已有内容原样保留；已在清单里的键不重复追加（重复注入是幂等的）。
 * 只有空行、`#` 注释行与「一行一个 `- 字段名`」的块式清单项算可安全追加；
 * 其他写法（flow 数组、缩进项、块标量、裸键、键值对等）追加后会让整份 YAML
 * 解析失败、酒馆什么都不排除，所以整份原样返回并报 ok:false（调用方放弃注入）。
 * 非字符串且非空值同样 ok:false（不覆盖用户内容）。
 * @param {unknown} existingBody
 * @param {readonly string[]} keys
 */
export function appendExcludeKeys(existingBody, keys) {
    if (existingBody !== undefined && existingBody !== null && typeof existingBody !== 'string') {
        return { ok: false, reason: 'antitrunc_exclude_body_invalid', body: existingBody };
    }
    const base = typeof existingBody === 'string' ? existingBody : '';
    const lines = base.length > 0 ? base.split('\n') : [];
    const present = new Set();
    for (const rawLine of lines) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
        const match = EXCLUDE_LIST_ITEM.exec(line);
        if (!match
            || EXCLUDE_KEY_UNSUPPORTED_START.test(match[1])
            || match[1].includes(':')) {
            return { ok: false, reason: 'antitrunc_exclude_body_unsupported', body: existingBody };
        }
        present.add(match[1]);
    }
    const appended = [];
    if (Array.isArray(keys)) {
        for (const key of keys) {
            if (typeof key !== 'string' || key.length === 0 || present.has(key)) continue;
            present.add(key);
            appended.push(`- ${key}`);
        }
    }
    if (appended.length === 0) return { ok: true, reason: null, body: base };
    const prefix = base.length === 0 ? '' : (base.endsWith('\n') ? base : `${base}\n`);
    return { ok: true, reason: null, body: `${prefix}${appended.join('\n')}` };
}

// ---- 面板五态 / 成本提示 ----

/**
 * 面板五态：守卫警告 > 生成失败 > 过期 > 有效 > 未生成。
 * @param {{cacheHit?: boolean, fingerprintExpired?: boolean, generationFailed?: boolean, guardBlocked?: boolean, guardReason?: string | null}} input
 */
export function antitruncPanelState(input) {
    const value = isPlainObject(input) ? input : {};
    let state;
    if (value.guardBlocked === true) state = ANTITRUNC_STATE.GUARDED;
    else if (value.generationFailed === true) state = ANTITRUNC_STATE.FAILED;
    else if (value.fingerprintExpired === true) state = ANTITRUNC_STATE.STALE;
    else if (value.cacheHit === true) state = ANTITRUNC_STATE.VALID;
    else state = ANTITRUNC_STATE.NOT_GENERATED;
    const message = state === ANTITRUNC_STATE.GUARDED
        ? antitruncGuardMessage(value.guardReason)
        : ANTITRUNC_STATE_MESSAGES[state];
    return { state, message };
}

/** 每节 max_tokens 地板 = 节数×1200+2000；非法入参 → null。 */
export function antitruncFloorTokens(sectionCount) {
    if (!Number.isInteger(sectionCount) || sectionCount < 1) return null;
    return sectionCount * 1200 + 2000;
}

// ---- 缓存 helpers（纯对象操作）----

export const ANTITRUNC_CACHE_MAX_PER_PRESET = 3;
export const ANTITRUNC_CACHE_MAX_GLOBAL = 20;

/**
 * 出题时的条目序列（含已关闭条目，按执行顺序）。layers 按条目位置存，而位置在
 * 新增、删除、排序之后会漂移——插进内容层尾部的新条目会顶替邻居的 content，
 * 结构层指纹却不变。缓存条目因此记下这个序列，查找与复核时要求与当前条目
 * 逐项一致（设计稿：新增、删除、排序按结构变化处理、提示重新生成；开关与
 * 改正文不在此列，由结构层指纹管）。任一条目缺 identifier → null。
 * @param {unknown} entries
 * @returns {string[] | null}
 */
export function antitruncEntryIdentifiers(entries) {
    if (!Array.isArray(entries)) return null;
    const identifiers = [];
    for (const entry of entries) {
        if (!isPlainObject(entry)) return null;
        identifiers.push(entry.identifier);
    }
    return validIdentifierList(identifiers) ? identifiers : null;
}

/**
 * 缓存条目记下的条目序列是否就是当前条目：数量、顺序、identifier 全同才算。
 * 没记序列的条目（本批之前写入的）一律算不一致。
 * @param {unknown} stored
 * @param {unknown} entries
 * @returns {boolean}
 */
export function sameAntitruncEntrySequence(stored, entries) {
    const current = antitruncEntryIdentifiers(entries);
    if (current === null || !validIdentifierList(stored) || stored.length !== current.length) {
        return false;
    }
    return stored.every((identifier, index) => identifier === current[index]);
}

function validIdentifierList(value) {
    if (!Array.isArray(value) || value.length === 0) return false;
    for (const identifier of value) {
        if (typeof identifier !== 'string' || identifier.length === 0) return false;
    }
    return true;
}

/**
 * 缓存查找（2026-12-19 修订）：只在本预设的条目里找，且要求「用该条目自己的
 * layers 对当前条目算出的结构层指纹」等于它的结构层键。命中即有效；找不到
 * 即过期（用户把条目改回去会重新命中，条目不同的预设不会命中同一条）。
 * 条目序列（见 antitruncEntryIdentifiers）对不上的条目直接跳过，不算指纹：
 * 位置漂移之后旧 layers 对新条目没有意义。
 * 存放键优先用结构层指纹；同一指纹已被别的预设占用时改用
 * `${结构层指纹}\u0000${预设名}`（见 cacheStorageKey），两种形态都认。
 * 形态不符/名单非法/指纹算不出 → null。调用方仍须在用之前重读一次预设再
 * 比对（缓存命中竞态，评审 H）。
 * @param {unknown} cache
 * @param {unknown} presetName
 * @param {unknown} entries
 * @returns {Promise<{key: string, cacheKey: string, sections: string[], layers: Record<string, string>, identifiers: string[]} | null>}
 */
export async function findAntitruncCacheEntry(cache, presetName, entries) {
    if (!isPlainObject(cache) || !Array.isArray(entries) || entries.length === 0) return null;
    const name = typeof presetName === 'string' ? presetName : '';
    for (const key of Object.keys(cache)) {
        const entry = cache[key];
        if (!isPlainObject(entry)) continue;
        if (cacheEntryGroup(entry) !== name) continue;
        if (!isValidSectionList(entry.sections)) continue;
        if (!isPlainObject(entry.layers)) continue;
        if (!sameAntitruncEntrySequence(entry.identifiers, entries)) continue;
        const structural = await structuralFingerprint(entries, entry.layers);
        if (structural !== key && key !== presetScopedCacheKey(structural, name)) continue;
        return {
            key: structural,
            cacheKey: key,
            sections: entry.sections.slice(),
            layers: { ...entry.layers },
            identifiers: entry.identifiers.slice(),
        };
    }
    return null;
}

function presetScopedCacheKey(structuralKey, presetName) {
    return presetName.length > 0 ? `${structuralKey}\u0000${presetName}` : structuralKey;
}

// 存放键：优先结构层指纹（旧条目、单预设情形都保持原键）；该键已被别的预设
// 占用时改用预设名限定的键，两个预设互不覆盖。同一预设已有限定键时继续用
// 它，避免同一预设同一条目出现两份。
function cacheStorageKey(cache, structuralKey, presetName) {
    if (presetName.length === 0) return structuralKey;
    const scoped = presetScopedCacheKey(structuralKey, presetName);
    if (isPlainObject(cache[scoped])) return scoped;
    const existing = cache[structuralKey];
    if (!isPlainObject(existing) || cacheEntryGroup(existing) === presetName) return structuralKey;
    return scoped;
}

function cacheEntryGroup(entry) {
    return typeof entry.presetName === 'string' && entry.presetName.length > 0 ? entry.presetName : '';
}

function cacheEntryLastUsed(entry) {
    return typeof entry.lastUsedAt === 'number' && Number.isFinite(entry.lastUsedAt)
        ? entry.lastUsedAt
        : 0;
}

function removeOldest(keys, cache, count) {
    let removed = 0;
    for (const key of keys) {
        if (removed >= count) break;
        delete cache[key];
        removed += 1;
    }
    return removed;
}

/**
 * 缓存数量上限（评审 G）：每预设 ≤3 条、全局 ≤20 条，按 lastUsedAt LRU 淘汰最旧。
 * 无 presetName 的旧条目共用一个分组（保守处理）。
 * @param {unknown} cache
 * @param {{maxPerPreset?: number, maxGlobal?: number}} [limits]
 * @returns {number} 淘汰条数
 */
export function enforceAntitruncCacheLimits(cache, limits) {
    if (!isPlainObject(cache)) return 0;
    const options = isPlainObject(limits) ? limits : {};
    const maxPerPreset = Number.isInteger(options.maxPerPreset) && options.maxPerPreset > 0
        ? options.maxPerPreset
        : ANTITRUNC_CACHE_MAX_PER_PRESET;
    const maxGlobal = Number.isInteger(options.maxGlobal) && options.maxGlobal > 0
        ? options.maxGlobal
        : ANTITRUNC_CACHE_MAX_GLOBAL;

    let removed = 0;
    const groups = new Map();
    for (const key of Object.keys(cache)) {
        const entry = cache[key];
        if (!isPlainObject(entry)) continue;
        const group = cacheEntryGroup(entry);
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(key);
    }
    for (const keys of groups.values()) {
        if (keys.length <= maxPerPreset) continue;
        const ordered = keys.slice().sort((a, b) => cacheEntryLastUsed(cache[a]) - cacheEntryLastUsed(cache[b]));
        removed += removeOldest(ordered, cache, keys.length - maxPerPreset);
    }

    const all = Object.keys(cache).filter((key) => isPlainObject(cache[key]));
    if (all.length > maxGlobal) {
        const ordered = all.sort((a, b) => cacheEntryLastUsed(cache[a]) - cacheEntryLastUsed(cache[b]));
        removed += removeOldest(ordered, cache, all.length - maxGlobal);
    }
    return removed;
}

/**
 * 写缓存条目：仅接受合法名单 + 对象 layers + 合法条目序列（identifiers，
 * 见 antitruncEntryIdentifiers；缺失或不合法不写入——查不到的条目不存）。
 * 同时记录 presetName（每预设上限分组）与 lastUsedAt（LRU）；数量上限在写入时
 * 执行（不依赖查找/清理）。
 * 存放键见 cacheStorageKey：结构层指纹优先，被别的预设占用时带预设名。
 * @param {Record<string, unknown>} cache
 * @param {unknown} structuralKey
 * @param {{sections?: unknown, layers?: unknown, identifiers?: unknown, presetName?: unknown, lastUsedAt?: unknown}} entry
 * @param {{maxPerPreset?: number, maxGlobal?: number, now?: number}} [options]
 */
export function writeAntitruncCacheEntry(cache, structuralKey, entry, options) {
    if (!isPlainObject(cache) || typeof structuralKey !== 'string' || structuralKey.length === 0) {
        return false;
    }
    if (!isPlainObject(entry) || !isValidSectionList(entry.sections)) return false;
    if (!isPlainObject(entry.layers)) return false;
    if (!validIdentifierList(entry.identifiers)) return false;
    const written = {
        sections: entry.sections.slice(),
        layers: { ...entry.layers },
        identifiers: entry.identifiers.slice(),
        lastUsedAt: typeof entry.lastUsedAt === 'number' && Number.isFinite(entry.lastUsedAt)
            ? entry.lastUsedAt
            : (isPlainObject(options) && typeof options.now === 'number' && Number.isFinite(options.now)
                ? options.now
                : Date.now()),
    };
    const presetName = typeof entry.presetName === 'string' ? entry.presetName : '';
    if (presetName.length > 0) {
        written.presetName = presetName;
    }
    setOwn(cache, cacheStorageKey(cache, structuralKey, presetName), written);
    enforceAntitruncCacheLimits(cache, options);
    return true;
}

/** 缓存命中时刷新最近使用时间（LRU）。返回是否命中并更新。 */
export function touchAntitruncCacheEntry(cache, cacheKey, now) {
    if (!isPlainObject(cache) || typeof cacheKey !== 'string' || cacheKey.length === 0) {
        return false;
    }
    const entry = cache[cacheKey];
    if (!isPlainObject(entry)) return false;
    entry.lastUsedAt = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
    return true;
}

// ---- 注入目标闸（custom 源且固定网关域）----

/**
 * 当前补全源是否指向固定网关数据面：source 必须是 custom，custom_url 必须是
 * https://api.apercus.ai[/...]，且 URL 不得携带用户名/口令。其他目标安静跳过。
 * @param {unknown} settings
 */
export function isGatewayCustomTarget(settings) {
    if (!isPlainObject(settings)) return false;
    if (settings.chat_completion_source !== 'custom') return false;
    if (typeof settings.custom_url !== 'string' || settings.custom_url.length === 0) return false;
    let url;
    try {
        url = new URL(settings.custom_url);
    } catch {
        return false;
    }
    if (url.protocol !== 'https:') return false;
    if (url.hostname !== GATEWAY_DATA_HOST) return false;
    if (url.port !== '' && url.port !== '443') return false;
    if (url.username.length > 0 || url.password.length > 0) return false;
    return true;
}


// ── 账户摘要（v1.79 plugin/me/account-summary）──
//
// 三件事在这个文件里：解析服务端返回的 {generation, summary}、把微度整数格式化成
// 六位小数、把摘要投影成展示行。渲染条件（代际三路全等）留在 ui/index.js ——
// 那是状态机，不是纯函数。

/** 摘要里八个非空金额键；四个 plan_* 单独判（同 null 或同非 null）。 */
const SUMMARY_MONEY_FIELDS = Object.freeze([
    'paid_balance',
    'project_free_balance',
    'reserved',
    'debt',
    'pending_topup',
    'issuable',
    'last_updated',
    'total_remaining',
]);

const SUMMARY_PLAN_FIELDS = Object.freeze([
    'plan_total',
    'plan_weekly_used',
    'plan_weekly_remaining',
    'plan_expires_at',
]);

function isNonNegativeSafeInteger(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Parse the server-side summary envelope. The gateway's thirteen keys are
 * validated field by field; a bad key rejects the whole payload (a partially
 * valid snapshot would display a made-up balance). `generation` must be a
 * non-empty string — an empty one is not renderable, by design.
 * @param {unknown} payload
 */
export function parseAccountSummaryEnvelope(payload) {
    if (!isPlainObject(payload)) return { ok: false, reason: 'summary_envelope_invalid' };
    const generation = payload.generation;
    if (typeof generation !== 'string' || generation.length === 0 || generation.length > 64) {
        return { ok: false, reason: 'summary_generation_invalid' };
    }
    const summary = payload.summary;
    if (!isPlainObject(summary)) return { ok: false, reason: 'summary_invalid' };
    for (const field of SUMMARY_MONEY_FIELDS) {
        if (!isNonNegativeSafeInteger(summary[field])) {
            return { ok: false, reason: `summary_${field}_invalid` };
        }
    }
    const planValues = SUMMARY_PLAN_FIELDS.map((field) => summary[field]);
    const filled = planValues.filter((value) => value !== null && value !== undefined).length;
    if (filled !== 0 && filled !== SUMMARY_PLAN_FIELDS.length) {
        return { ok: false, reason: 'summary_plan_partial' };
    }
    if (filled === SUMMARY_PLAN_FIELDS.length) {
        for (let index = 0; index < SUMMARY_PLAN_FIELDS.length; index += 1) {
            if (!isNonNegativeSafeInteger(planValues[index])) {
                return { ok: false, reason: `summary_${SUMMARY_PLAN_FIELDS[index]}_invalid` };
            }
        }
        // 到期时刻 0 表示「未知」，不是合法时刻。
        if (summary.plan_expires_at < 1) {
            return { ok: false, reason: 'summary_plan_expires_at_invalid' };
        }
    }
    if (!isNonNegativeSafeInteger(summary.observed_at) || summary.observed_at < 1) {
        return { ok: false, reason: 'summary_observed_at_invalid' };
    }
    const value = { observed_at: summary.observed_at };
    for (const field of SUMMARY_MONEY_FIELDS) value[field] = summary[field];
    for (const field of SUMMARY_PLAN_FIELDS) {
        value[field] = filled === 0 ? null : summary[field];
    }
    return { ok: true, value: Object.freeze({ generation, summary: Object.freeze(value) }) };
}

/**
 * Format a micro-unit integer as a six-decimal string. Uses BigInt integer
 * division so no float ever touches the value: 1e18 micro would lose precision
 * as a Number. Negative input returns null (debt is reported as its own key,
 * never as a negative balance).
 * @param {number} micro
 */
export function formatMicroAmount(micro) {
    if (!isNonNegativeSafeInteger(micro)) return null;
    const total = BigInt(micro);
    const scale = 1000000n;
    const whole = total / scale;
    const fraction = total % scale;
    return `${whole}.${fraction.toString().padStart(6, '0')}`;
}

/**
 * Rows for the summary block. `debt = 0` is shown explicitly as 0 rather than
 * hidden — hiding it would read as "unknown", which is a different state.
 * @param {ReturnType<typeof parseAccountSummaryEnvelope>['value']['summary']} summary
 */
export function accountSummaryRows(summary) {
    const rows = [
        { key: 'total_remaining', label: '总剩余（本项目免费额度）', value: formatMicroAmount(summary.total_remaining) },
        { key: 'paid_balance', label: '付费余额', value: formatMicroAmount(summary.paid_balance) },
        { key: 'debt', label: '欠额', value: formatMicroAmount(summary.debt) },
    ];
    if (summary.plan_total === null) {
        rows.push({ key: 'plan', label: '套餐', value: '无套餐' });
        return { rows, hasPlan: false };
    }
    rows.push({ key: 'plan_weekly', label: '本周套餐剩余 / 总量', value: `${formatMicroAmount(summary.plan_weekly_remaining)} / ${formatMicroAmount(summary.plan_total)}` });
    rows.push({ key: 'plan_expires_at', label: '套餐到期', value: formatUtcTimestamp(summary.plan_expires_at) });
    return { rows, hasPlan: true };
}

/** UTC 秒 → YYYY-MM-DD（只到日；精确时刻对用户没有意义）。 */
function formatUtcTimestamp(seconds) {
    if (!isNonNegativeSafeInteger(seconds) || seconds < 1) return '未知';
    const date = new Date(seconds * 1000);
    if (Number.isNaN(date.getTime())) return '未知';
    return date.toISOString().slice(0, 10);
}

/**
 * 代际三路全等判据：响应携带的代际 == 最近一次 /status 确认的非空代际 ==
 * 发起请求时记录的值。任一不等即不渲染——这是跨账号展示的唯一闸门。
 * 空值一律判不等（空值只用于兼容解析，绝不参与渲染）。
 * @param {string} responseGeneration
 * @param {string} statusGeneration
 * @param {string} requestGeneration
 */
export function summaryGenerationMatches(responseGeneration, statusGeneration, requestGeneration) {
    if (typeof responseGeneration !== 'string' || responseGeneration.length === 0) return false;
    if (typeof statusGeneration !== 'string' || statusGeneration.length === 0) return false;
    if (typeof requestGeneration !== 'string' || requestGeneration.length === 0) return false;
    return responseGeneration === statusGeneration && responseGeneration === requestGeneration;
}
