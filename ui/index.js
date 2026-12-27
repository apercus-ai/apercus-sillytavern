/**
 * Apercus Gateway — SillyTavern UI extension.
 *
 * Source-checked against SillyTavern 1.17.0 files only (st-context.js getContext,
 * events.js event names, openai.js custom source, chat-completions.js custom
 * URL assembly and json_schema mapping, script.js context budget, preset-manager.js
 * preset objects, #leftSendForm). It has been loaded and smoke-tested in a
 * local SillyTavern 1.17.0 instance; smoke is not acceptance, and other
 * versions are not checked.
 *
 * Current boundary:
 * - Reads: /api/plugins/apercus-gateway status, connect/status, keys, models,
 *   model-health and balance. Query-surface passthroughs keep the login
 *   credential server-side.
 * - B1 v3 connect: POST /connect returns only {status, authorize_url}; the
 *   browser opens the whitelisted gateway authorize page and polls
 *   GET /connect/status every 5s. Authorized is not connected; the tavern
 *   connection state is never claimed by the plugin.
 * - B3 key/model selection: the key list is display-only (masked, never a
 *   plaintext key). Selecting a chat-face model opens a confirm dialog; on
 *   confirm the UI writes custom_url/custom_model and saves, then the server
 *   writes api_key_custom; if the server refuses, the UI rolls both settings
 *   back. The chat completion source is switched only after server success and
 *   through ST's native source entry (direct assignment only as a no-jQuery
 *   fallback). B2 planning reuses the same custom_model.
 * - B3 metering: balance rows plus H/K (display-only) and a memory context
 *   meter built from a local o200k estimate, official dry-run preview and
 *   actual apercus usage anchor, with budget from memory contextTokenBudget.
 *   It does not call ST token counters or read ST context limits. Local
 *   components exclude the worldbook; official preview uses assembled input.
 *   Estimation never blocks generation; a real generation start waits only
 *   for an in-flight calibration dry-run preview stage, never for the untimed
 *   official preview count, which continues in the background.
 * - B2 anti-truncation (default off): one manual /plan call produces the section
 *   list and the entry layers together (via the plugin /plan route, no timeout);
 *   injection writes only the two request-scoped apercus_antitrunc keys into
 *   custom_include_body and merges tool-declaration keys into the request copy's
 *   custom_exclude_body at CHAT_COMPLETION_SETTINGS_READY. No fallback list, no
 *   silent default, and preset edits never trigger a model call.
 * - Memory panel: summary events are display-only. The character roster, the
 *   analysis settings and the summary settings are written to the chat's own
 *   chat_metadata (apercus_memory, apercus_state) through the single
 *   POST /memory/metadata route; the two profiles (summaryProfile /
 *   analysisProfile) are written only to extension_settings.apercus_state_profile
 *   through ST settings save. State
 *   analysis is triggered after a generation and only sends once it has both a
 *   request budget and a whole-request count (exact or approximate): it counts
 *   through the plugin /memory/count route, then sends the very same request through
 *   /memory/chat, with the model selected for the plugin. The memory runtime
 *   wires state/recall injection, recall-tag search (ST Chat Completions
 *   generate endpoint), summary compression/backfill and profile learning
 *   through the same memory-1 estimator and fixed plugin routes.
 * - All remote strings are assigned with textContent. No HTML string sinks,
 *   no browser storage, and no credentials or raw keys are persisted.
 */

import { getContext } from '../../../extensions.js';
// ST 1.17.0 public/script.js:7943 `export async function saveSettings(loopCounter)`
// 是真正落盘的入口（失败在内部 toast，不抛出）；st-context 只暴露
// saveSettingsDebounced。G2：写 custom_url/custom_model 后必须 await 它，并用
// SETTINGS_UPDATED 事件确认保存成功，再请求服务端写 Custom key。
import { saveSettings as nativeSaveSettings } from '../../../../script.js';
import {
    syncMesToSwipe as nativeSyncMesToSwipe,
    extension_prompt_types as nativePromptTypes,
    extension_prompt_roles as nativePromptRoles,
} from '../../../../script.js';
import { hideChatMessageRange as nativeHideChatMessageRange } from '../../../../scripts/chats.js';
import * as L from './logic.mjs';
import * as MP from './memory/panel-logic.mjs';
import { createMemoryRequestHooks } from './memory/request-hooks.mjs';
import { readRequestTokenBudget } from './memory/state-store.mjs';
import { createStatePanel } from './state-panel.mjs';
import { createStAdapter } from './memory/st-adapter.mjs';
import { createMemoryFeature } from './memory/feature.mjs';
import { createMetadataWriter } from './memory/metadata-writer.mjs';
import { createProfilePanel } from './profile-panel.mjs';
import { readProfile } from './memory/profile.mjs';
import { createLastRequestStore } from './token/last-request.mjs';
import { createContextMeter } from './token/context-meter.mjs';
import { createFetchObserver } from './token/fetch-observer.mjs';
import { buildStateBlocks } from './memory/state-injection.mjs';

const ROUTE = '/api/plugins/apercus-gateway';
// Capture the page's native fetch before the read-only observer wraps it; the
// plugin's own requests and recall search use this reference directly.
const NATIVE_FETCH_KEY = Symbol.for('apercus.gateway.nativeFetch');
function captureNativeFetch() {
    const existing = globalThis[NATIVE_FETCH_KEY];
    if (typeof existing === 'function') return existing;
    const current = typeof globalThis.fetch === 'function' ? globalThis.fetch : null;
    if (typeof current === 'function') {
        try {
            Object.defineProperty(globalThis, NATIVE_FETCH_KEY, {
                value: current, configurable: false, writable: false,
            });
        } catch {
            globalThis[NATIVE_FETCH_KEY] = current;
        }
    }
    return current;
}
const nativeFetch = captureNativeFetch();
const STATUS_KEYS = L.STATUS_PROTOCOLS;
// 浮层定位参数。style.css 里的 72px / 70vh 只是脚本定位前的兜底，
// 打开后由 positionPopover 写内联样式覆盖。
const POPOVER_EDGE_GAP_PX = 8;
const POPOVER_FALLBACK_BOTTOM_PX = 72;
const POPOVER_VIEWPORT_MARGIN_PX = 12;
const POPOVER_MAX_HEIGHT_RATIO = 0.7;
// 输入栏上方可用高度低于该值时，若下方更宽裕就把浮层翻到输入栏下方。
const POPOVER_MIN_ABOVE_PX = 160;

const state = {
    status: null,
    statusError: null,
    keys: null,
    keysError: null,
    models: null,
    modelsError: null,
    modelHealth: null,
    modelHealthError: null,
    balance: null,
    balanceError: null,
    keysPending: false,
    modelsPending: false,
    modelHealthPending: false,
    // 浮层「刷新」的整个操作（/status → 查询面）在途：期间锁定浮层模型下拉并
    // 把确认视为 pending，避免 /status 等待窗口内提交随后可能被新目录移除的模型。
    popoverRefreshPending: false,
    balancePending: false,
    contextMeter: { used: null, max: null },
    wasAuthorized: false,
    connectPending: false,
    // 退出登录在途：与连接共用 connectPending 的互斥语义，但提示文案要分开
    //（复用会让登录区在退出时显示“正在发起连接…”）。
    logoutPending: false,
    connectPolling: false,
    connectPollInFlight: false,
    // 轮询会话序号：start/stop 各自增一次。在途响应回来时序号已变，说明它属于
    // 上一次会话（logout、另一标签换绑、重新发起连接），不得应用其结果。
    connectPollSeq: 0,
    connectPollTimer: null,
    connectStatus: null,
    connectError: null,
    // 错误来源：'connect'（可被后续确认的授权态清除）/ 'logout'（自有生命周期）。
    connectErrorKind: null,
    // 当前这条错误的编号（connectErrorSeq 的副本）。/status 只在发起时已
    // 看到同一条错误时才允许清除它。
    connectErrorSeq: 0,
    // G7：授权态下的周期 /status 刷新（触发服务端 1h 机会式探活/续期）。
    statusRefreshTimer: null,
    // 当前定时器用的周期（展开期 60s / 收起 60min）；变化时重建 interval。
    statusRefreshMs: 0,
    // G11：自动开窗被浏览器拦截 → true；轮询期间保留回退提示不被覆盖。
    connectFallback: false,
    // /connect/status 返回契约外形状：停止轮询并抑制 renderStatus 的自动恢复，
    // 否则缓存 pending 会立即重启轮询、形成无 5 秒间隔的紧循环。合法的 /status
    // 或用户重新点「连接」后解除。
    connectContractFailed: false,
    // G2：保存路径降级（无 script.js saveSettings / 无法确认 SETTINGS_UPDATED）。
    settingsSaveUncertain: false,
    // H4：最近一次 authorized 观察到的账号标识（服务端 /status 的 username；
    // 不含登录凭据）与连接世代计数。username 变化或重新进入授权态时世代 +1，
    // 清空 keys/models/balance/模型表现/上下文缓存并重新拉取；旧世代在途响应丢弃。
    authIdentity: null,
    authGeneration: 0,
    // 账户摘要（v1.79）：summary 只在代际三路全等时才渲染；summaryGeneration
    // 是最近一次 /status 确认过的非空代际——空串表示「还不知道」，此时不取数、
    // 不渲染。summaryPending 防重复请求，summaryError 存降级文案。
    summary: null,
    summaryGeneration: '',
    summaryError: null,
    summaryPending: false,
    // 摘要面报告绑定已变（409 binding_changed）或代际对不上时置真：此刻
    // 本标签缓存的余额快照同样可能属于旧绑定，收起态必须停止显示任何数字，
    // 直到下一次 /status 确认代际（或摘要面成功取回）为止。quotaConflictSeq
    // 每次置冲突自增，在途余额响应凭它作废（即便冲突标记随后被 /status 解除）。
    quotaBindingConflict: false,
    quotaConflictSeq: 0,
    // 摘要在 409 logout_in_flight 时置真：退出流程还在撤远程凭据，同代际的
    // authorized /status 不能解除该冲突，必须等绑定变化或摘要面成功取回。
    quotaConflictHoldStatus: false,
};

// 连接按钮旁的用户披露（规格：30 天有效期 + 门户断开指引）。
const CONNECT_DISCLOSURE = '登录有效期最长 30 天，到期需重新网页授权；断开插件请到门户“退出所有酒馆插件”。';
const CONNECT_POLL_MS = 5000;

// B2 防截断分节运行态：全部内存态。开关默认关、不持久化。
const antitrunc = {
    supported: false,
    enabled: false,
    generating: false,
    // 生成期间那一次 /plan 的 AbortController，只用于用户点「取消生成」。
    generationController: null,
    // 本次生成的开始时间（毫秒时间戳）：之后一小段时间内的点击不当作取消。
    generationStartedAt: 0,
    evaluating: false,
    evaluatePending: false,
    // 生成期间预设被切换：完成后重新评估当前预设。
    refreshAfterGeneration: false,
    // 生成失败标记（面板五态之一）；成功后清除。
    generationFailed: false,
    // 守卫警告（最终请求形态触发弃臂）；状态条常驻，toast 仅首次。
    guardBlocked: false,
    guardReason: null,
    guardToastShown: false,
    // 最近一次成功写入的完整 custom_include_body；只存内存，用于识别插件旧键。
    lastInjectedBody: null,
    // max_tokens 地板提示的一次性 toast 去重值。
    floorToastValue: null,
    presetName: null,
    sections: null,
    layers: null,
    // 当前结构指纹 / 当前 sections 对应的缓存键。
    structuralFingerprint: null,
    sectionsKey: null,
    cacheHit: false,
    fingerprintExpired: false,
    suggestedMaxTokens: null,
    // F11/H2：本地是否已知插件写过 Custom key（true/false；null＝未知）。仅作
    // 展示/诊断缓存，不作为 /release-custom-key 的跳过快路径——非网关 URL 时
    // 始终由服务端按信封归属幂等清理（跨标签页的 false 会漏清）。
    customKeyPresent: null,
    cleanupInFlight: false,
    cleanupPromise: null,
    cleanupRequestKey: null,
    cleanupAttemptUrl: null,
    cleanupAttemptAt: 0,
};

// 插件在哪个请求副本上写入过 custom_exclude_body、写入前是什么：按请求对象身份
// 记录，随对象回收。只还原同一个对象——酒馆每次请求都新建副本（1.17.0
// public/scripts/openai.js:2625，1.19.1 :2803），别的请求即使文字恰好相同也是
// 用户自己的内容，不碰。
const injectedExcludeBodies = new WeakMap();

let ctx = null;
let els = null;
let memEls = null;
let entriesPage = 1;
let entrySourcesView = null;
let entryEditDraft = null;
let statePanel = null;
let memoryHooks = null;
let memoryFeature = null;
let memoryReloadInflight = null;
let metadataWriter = null;
let metadataLoadEpoch = 0;
const metadataWriterOwner = Object.freeze({});
let profilePanel = null;
let infoDialog = null;
let infoOpener = null;
let evaluateSeq = 0;
// H4：/status 响应序号；只接受最新一次请求的结果，避免旧账号的迟到状态
// 覆盖新账号（账号切换判定本身来自 /status）。
let statusRequestSeq = 0;
let relayStatusSyncInFlight = null;
// 连接类错误的编号：每次写入一条新的连接错误时递增并记在 state 上。
// /status 在**发起时**采样它，只有「发起时已经看到当前这条错误」的响应才
// 有权清除——失败之前就在途的那次刷新拿到的 authorized 描述的是失败前的
// 服务端状态，它晚到一步会把刚显示的失败提示擦掉，用户以为连接没失败。
let connectErrorSeq = 0;
// 最近一次 /status 的 promise：焦点回调要等「最新那一次」落定，而不是等自己
// 发的那一次（周期刷新可能抢占它，而被抢占的那次不会更新 state.status）。
let statusInflight = Promise.resolve();
let modelRequestSeq = 0;
// W8：预设应用计数。接入等待期间预设被切换时，旧快照不得回滚覆盖新预设。
let presetChangeSeq = 0;
// W8b：最近一次预设切换是否显式携带并应用 custom_url（预设拥有 URL 时
// 不恢复旧快照；预设未改 URL 时，本次流程写入的网关 URL 可以安全回滚）。
let presetOwnsCustomUrl = false;
// W8：/apply-model 串行队列。两个确认重叠时，后者等前者完全落定（含回滚/
// 取消清理）后再读取设置，避免旧流程的恢复动作覆盖新流程、或旧响应清理新 key。
let applyQueueTail = Promise.resolve();
// 接入流程（含排队等待与失败恢复）进行中计数：期间禁止状态刷新触发的
// `/relay-sync` 无 attempt 同步，避免抢先轮换/作废本次接入的 attempt 令牌。
let applyFlowActive = 0;
let modelDialog = null;
let modelDialogLine = null;
let modelDialogSourceLine = null;
let modelDialogRelayLine = null;
let modelDialogConfirm = null;
let modelDialogCancel = null;
let modelDialogName = null;
let modelDialogFace = null;
let modelDialogSwitchSource = false;
let modelOpener = null;
let popoverOpen = false;
let contextMeter = null;
let contextObserver = null;
let lastRequestStore = null;
let latestDryRunRequest = null;
let dryRunSeq = 0;
let lastContextIdentityKey = '';

// F7：ST 1.17.0 的 getContext() 每次返回新对象、onlineStatus / oai_settings 等
// 是值快照。渲染/计量前重新取一次，避免把启动时的旧状态永久缓存。
function refreshCtx() {
    try {
        const fresh = getContext();
        if (fresh && typeof fresh === 'object') ctx = fresh;
    } catch {
        // 取上下文失败沿用现有 ctx；渲染仍以 fail-closed 显示未知。
    }
    return ctx;
}

function freshChatSettings() {
    refreshCtx();
    return ctx && isPlainObj(ctx.chatCompletionSettings) ? ctx.chatCompletionSettings : null;
}

function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
}

function isPlainObj(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function buildPanel() {
    const root = h('div', 'extension_container ag-root');
    const panel = h('section', 'ag-panel inline-drawer-content');
    panel.id = 'apercus_gateway_panel';
    panel.setAttribute('aria-labelledby', 'apercus_gateway_title');
    panel.tabIndex = -1;

    const header = h('div', 'ag-header');
    const heading = h('h4', 'ag-title');
    heading.id = 'apercus_gateway_title';
    heading.textContent = 'Apercus Gateway';
    const stamp = h('span', 'ag-stamp', 'APERCUS');
    const dot = h('span', 'ag-dot ag-dot-unknown');
    dot.setAttribute('aria-hidden', 'true');
    header.append(heading, stamp, dot);

    // 与 ST 其他扩展一致：整块放进 inline-drawer，标题栏可点击收起/展开。
    const drawer = h('div', 'inline-drawer ag-drawer');
    const headerToggle = h('div', 'inline-drawer-toggle inline-drawer-header');
    headerToggle.setAttribute('role', 'button');
    headerToggle.setAttribute('tabindex', '0');
    headerToggle.setAttribute('aria-expanded', 'false');
    headerToggle.setAttribute('aria-labelledby', 'apercus_gateway_title');
    const drawerIcon = h('div', 'fa-solid fa-circle-chevron-down inline-drawer-icon down');
    drawerIcon.setAttribute('aria-hidden', 'true');
    headerToggle.append(header, drawerIcon);
    drawer.append(headerToggle, panel);

    const statusLine = h('p', 'ag-status');
    statusLine.setAttribute('role', 'status');
    statusLine.setAttribute('aria-live', 'polite');
    statusLine.textContent = '正在读取插件状态…';

    const protocolLine = h('div', 'ag-protocols');
    const chips = {};
    for (const face of STATUS_KEYS) {
        const chip = h('span', 'ag-chip', `${face}：未加载`);
        chips[face] = chip;
        protocolLine.append(chip);
    }

    const authRow = h('div', 'ag-auth');
    const loginButton = h('button', 'menu_button ag-btn', '连接 Apercus');
    loginButton.type = 'button';
    loginButton.id = 'apercus_gateway_login';
    const logoutButton = h('button', 'menu_button ag-btn', '退出登录');
    logoutButton.type = 'button';
    logoutButton.hidden = true;
    const loginNote = h('span', 'ag-note');
    // G11：授权页被浏览器拦截时的回退入口（只在地址通过白名单后写入 href）。
    const connectLink = h('a', 'ag-note ag-connect-link', '打开网关授权页');
    connectLink.hidden = true;
    connectLink.target = '_blank';
    connectLink.rel = 'noopener noreferrer';
    const connectHint = h('p', 'ag-note ag-connect-hint', CONNECT_DISCLOSURE);
    authRow.append(loginButton, logoutButton, loginNote);
    const authBlock = h('div', 'ag-auth-block', '');
    authBlock.append(authRow, connectLink, connectHint);

    const actions = h('div', 'ag-actions');
    const keysButton = h('button', 'menu_button ag-btn', '刷新 Key');
    keysButton.type = 'button';
    const modelsButton = h('button', 'menu_button ag-btn', '刷新模型');
    modelsButton.type = 'button';
    const balanceButton = h('button', 'menu_button ag-btn', '刷新额度');
    balanceButton.type = 'button';
    const infoButton = h('button', 'menu_button ag-btn', '说明');
    infoButton.type = 'button';
    actions.append(keysButton, modelsButton, balanceButton, infoButton);

    const keysTitle = h('h5', 'ag-section-title', 'Key 列表（只读）');
    const keysList = h('div', 'ag-list ag-key-list');
    const keysNote = h('p', 'ag-note', '登录后可用。');

    const modelsTitle = h('h5', 'ag-section-title', '选择模型（Custom 源）');
    const modelsList = h('div', 'ag-list ag-model-picker');
    const modelsSelect = h('select', 'text_pole ag-model-select');
    modelsSelect.id = 'apercus_gateway_model_select';
    modelsSelect.setAttribute('aria-label', '选择模型（Custom 源）');
    modelsSelect.disabled = true;
    const modelsReapply = h('button', 'menu_button ag-reapply', '重新接入当前模型');
    modelsReapply.type = 'button';
    modelsReapply.disabled = true;
    modelsReapply.addEventListener('click', () => {
        const settings = freshChatSettings();
        const currentModel = settings && typeof settings.custom_model === 'string'
            ? settings.custom_model : null;
        if (!currentModel || !state.models) return;
        const item = state.models.items.find((entry) => entry.name === currentModel);
        if (!item || !L.isModelSelectableWithRelay(item, true, state.status)) {
            renderModels();
            return;
        }
        openModelDialog(currentModel, modelsReapply);
    });
    modelsList.append(modelsSelect, modelsReapply);
    modelsSelect.addEventListener('change', () => onModelSelectChange(modelsSelect));
    const modelsNote = h('p', 'ag-note', '登录后可用。');

    // 模型表现：默认折叠；收起时只显示条目数和一个独立刷新按钮。刷新不能
    // 冒泡成原生 details 的展开/收起，也不能连带再请求一次模型目录。
    const modelHealthDetails = document.createElement('details');
    modelHealthDetails.className = 'ag-model-health';
    modelHealthDetails.id = 'apercus_gateway_model_health';
    modelHealthDetails.open = false;
    modelHealthDetails.hidden = true;
    const modelHealthSummary = document.createElement('summary');
    modelHealthSummary.className = 'ag-model-health-summary';
    const modelHealthTitle = h('span', 'ag-model-health-title', '模型表现（0）');
    const modelHealthRefresh = h('button', 'menu_button ag-model-health-refresh', '刷新');
    modelHealthRefresh.type = 'button';
    modelHealthRefresh.disabled = true;
    modelHealthRefresh.setAttribute('aria-label', '刷新模型表现');
    modelHealthRefresh.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        void refreshModelHealth();
    });
    modelHealthSummary.append(modelHealthTitle, modelHealthRefresh);
    const modelHealthRows = h('div', 'ag-list ag-model-health-rows');
    // ponytail: 网关契约当前固定 24h；契约若改成可变窗口，再透传
    // window_seconds，避免两端文案长期分叉。
    const modelHealthFootnote = h('p', 'ag-note ag-model-health-footnote',
        '全站近 24 小时的观测，不代表下一次调用。');
    modelHealthDetails.append(modelHealthSummary, modelHealthRows, modelHealthFootnote);

    // 额度区：收起时只给「当前剩余额度」一个数，展开后才露出明细。摘要优先
    // （通行证是账权权威）；旧钱包快照在摘要可用时整组隐藏，避免两套数字并排。
    const quotaTitle = h('h5', 'ag-section-title', '额度');
    const quotaDetails = document.createElement('details');
    quotaDetails.className = 'ag-quota';
    quotaDetails.open = false;
    const quotaSummary = document.createElement('summary');
    quotaSummary.className = 'ag-quota-summary';
    const quotaPreviewLabel = h('span', 'ag-quota-label', '当前剩余额度');
    const quotaPreviewValue = h('span', 'ag-quota-value', '—');
    quotaPreviewValue.id = 'apercus_gateway_quota_preview';
    const quotaHint = h('span', 'ag-quota-hint', '详情');
    quotaSummary.append(quotaPreviewLabel, quotaPreviewValue, quotaHint);
    const quotaBody = h('div', 'ag-quota-body');
    quotaDetails.append(quotaSummary, quotaBody);
    quotaDetails.addEventListener('toggle', () => {
        quotaHint.textContent = quotaDetails.open ? '收起' : '详情';
    });

    // 账户摘要区块：与余额分开，因为来源不同（通行证账户面 vs 旧钱包面），
    // 且摘要有代际守卫——未确认代际时整块隐藏，不留可能属于上一账号的数字。
    const summaryTitle = h('h5', 'ag-section-title', '账户摘要（通行证）');
    const summaryList = h('div', 'ag-list');
    const summaryNote = h('p', 'ag-note');
    const summaryBlock = h('div', 'ag-summary-block ag-quota-group');
    summaryBlock.hidden = true;
    summaryBlock.append(summaryTitle, summaryList, summaryNote);

    // 旧钱包快照（只在摘要不可用时作为降级明细显示）。
    const balanceTitle = h('h5', 'ag-section-title', '旧钱包快照（只读）');
    const balanceList = h('div', 'ag-list');
    const balanceNote = h('p', 'ag-note');
    const balanceGroup = h('div', 'ag-quota-group');
    balanceGroup.append(balanceTitle, balanceList, balanceNote);

    quotaBody.append(summaryBlock, balanceGroup);

    const meterTitle = h('h5', 'ag-section-title', '上下文用量（估算）');
    const meterLine = h('p', 'ag-meter', '登录后可用。');
    meterLine.id = 'apercus_gateway_context_meter';
    meterLine.setAttribute('role', 'status');
    meterLine.setAttribute('aria-live', 'polite');
    const meterNote = h('p', 'ag-note', '估算值：网关按可信输入 token 计费，严格大于阈值才追加。');

    const antitruncSection = antitrunc.supported ? buildAntitruncSection() : null;

    const boundary = h('p', 'ag-boundary');
    boundary.textContent = '连接走网关官方网页授权（v1.35 草稿存根）；「已授权」不等于「已连接」，酒馆连接状态以酒馆自身结果为准。Key 列表只显示名称/脱敏标识/状态，不显示明文；选择模型经确认后才由插件服务端写入 Custom 源 key，并在确认后写 custom_url / custom_model（不偷偷改 source）。防截断分节默认关闭，只写请求级注入键。';

    const version = h('p', 'ag-version');
    version.textContent = '版本说明：已按 SillyTavern 1.17.0 源码核对，并在本地 1.17.0 实例做过安装加载冒烟（非验收）；不声明支持其他版本。';

    panel.append(
        statusLine,
        protocolLine,
        authBlock,
        actions,
        keysTitle,
        keysNote,
        keysList,
        modelsTitle,
        modelsNote,
        modelsList,
        modelHealthDetails,
        quotaTitle,
        quotaDetails,
        meterTitle,
        meterLine,
        meterNote,
    );
    if (antitruncSection) panel.append(antitruncSection.wrap);
    panel.append(boundary, version);
    root.append(drawer);

    // ST 在 document 上监听 .inline-drawer-toggle 并执行 slideToggle；这里只
    // 补键盘操作与 aria-expanded 同步（等 ST 更新完 icon class 再读状态）。
    //
    // 三条入口（页头点击、ST 的 inline-drawer-toggle 事件、键盘 Enter/Space）
    // 都汇到这里，所以展开时的「重新校验一次 + 取一次摘要」挂在这一处即可，
    // 不用在每个入口各写一遍、也不会漏掉常规抽屉展开。
    let drawerExpanded = false;
    const syncDrawerAria = () => {
        const expanded = drawerIcon.classList.contains('up');
        headerToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        if (expanded && !drawerExpanded) {
            // 展开即重新校验：短轮询的残余窗口（≤1 周期）在用户主动看面板时
            // 立即收窄到 0。同时按新周期重建 timer（60min → 60s）。
            void refreshStatus();
            void refreshAccountSummary();
            void runMemoryReloadPass();
        }
        // 周期表按「可见性」重建，不看当前是否已经授权：先前状态读失败时
        // state.status 还是 null，若这里被 isAuthorized 挡住，表就停在展开
        // 前的 60min（或根本没建），而用户正盯着一个展开的面板。未授权时
        // refreshStatus 拿到结果后会自己 stopStatusRefresh，不需要在这里挡。
        ensureStatusRefresh(true);
        drawerExpanded = expanded;
    };
    headerToggle.addEventListener('click', () => {
        window.setTimeout(syncDrawerAria, 0);
    });
    drawer.addEventListener('inline-drawer-toggle', () => {
        window.setTimeout(syncDrawerAria, 0);
    });
    headerToggle.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            headerToggle.click();
        }
    });

    loginButton.addEventListener('click', () => { void doConnect(); });
    logoutButton.addEventListener('click', () => { void doLogout(); });
    keysButton.addEventListener('click', () => { void refreshKeys(); });
    modelsButton.addEventListener('click', () => { void refreshModels(); });
    balanceButton.addEventListener('click', () => {
        // 「刷新额度」同时刷两块：用户按的是「拿最新数字」，只刷一半会让摘要
        // 停在旧快照上，而它恰是主数字。
        void refreshBalance();
        void refreshAccountSummary();
    });
    infoButton.addEventListener('click', () => openInfo(infoButton));

    return {
        root,
        drawer,
        headerToggle,
        drawerIcon,
        panel,
        statusLine,
        dot,
        chips,
        loginButton,
        logoutButton,
        loginNote,
        connectLink,
        connectHint,
        keysButton,
        modelsButton,
        balanceButton,
        keysNote,
        keysList,
        modelsNote,
        modelsList,
        modelsSelect,
        modelsReapply,
        modelHealthDetails,
        modelHealthTitle,
        modelHealthRefresh,
        modelHealthRows,
        quotaDetails,
        quotaPreviewLabel,
        quotaPreviewValue,
        quotaHint,
        balanceGroup,
        balanceNote,
        balanceList,
        summaryBlock,
        summaryList,
        summaryNote,
        meterTitle,
        meterLine,
        meterNote,
        ...(antitruncSection || {}),
    };
}

// 防截断分节面板：开关默认关；状态条五态；生成按钮手动触发；当前清单展示。
function buildAntitruncSection() {
    const wrap = h('div', 'ag-antitrunc');

    const title = h('h5', 'ag-section-title', '防截断分节');
    const toggleRow = h('label', 'ag-antitrunc-toggle');
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.id = 'apercus_gateway_antitrunc_toggle';
    toggle.checked = false;
    const toggleText = h('span', null, '启用注入（默认关闭）');
    toggleRow.append(toggle, toggleText);

    const statusLine = h('p', 'ag-antitrunc-state');
    statusLine.id = 'apercus_gateway_antitrunc_state';
    statusLine.setAttribute('role', 'status');
    statusLine.setAttribute('aria-live', 'polite');

    const note = h('p', 'ag-antitrunc-note');
    note.setAttribute('role', 'status');
    note.hidden = true;

    const actions = h('div', 'ag-actions');
    const button = h('button', 'menu_button ag-btn', '生成节名单');
    button.type = 'button';
    button.disabled = true;
    const suggest = h('button', 'menu_button ag-btn', '应用建议值');
    suggest.type = 'button';
    suggest.hidden = true;
    const cost = h('span', 'ag-note', L.ANTITRUNC_COST_HINT);
    actions.append(button, suggest, cost);

    const listTitle = h('p', 'ag-note', '当前清单：');
    const list = h('div', 'ag-antitrunc-sections');

    wrap.append(title, toggleRow, statusLine, note, actions, listTitle, list);

    toggle.addEventListener('change', onAntitruncToggleChange);
    // 生成期间同一个按钮就是「取消生成」（/plan 不设超时，用户要能主动中断等待）。
    button.addEventListener('click', () => {
        void (antitrunc.generating ? cancelGeneration() : generateSections());
    });
    suggest.addEventListener('click', applySuggestedMaxTokens);

    return {
        wrap,
        antitruncToggle: toggle,
        antitruncState: statusLine,
        antitruncNote: note,
        antitruncButton: button,
        antitruncSuggest: suggest,
        antitruncCost: cost,
        antitruncSections: list,
    };
}

function buildMemoryPanel() {
    const section = h('section', 'ag-panel ag-memory');
    section.id = 'apercus_memory_panel';
    section.setAttribute('aria-labelledby', 'apercus_memory_title');

    const header = h('div', 'ag-header');
    const heading = h('h4', 'ag-title');
    heading.id = 'apercus_memory_title';
    heading.textContent = '记忆';
    header.append(heading, h('span', 'ag-stamp', 'APERCUS'));

    const statusLine = h('p', 'ag-status');
    statusLine.setAttribute('role', 'status');
    statusLine.setAttribute('aria-live', 'polite');
    statusLine.textContent = '正在读取记忆状态…';

    const recallLine = h('p', 'ag-note');
    const compressionLine = h('p', 'ag-note');

    // 上下文计量：紧凑状态区，签名元素为准确度徽章 + 细分预算条，
    // 组件分项默认折叠。只读本地/usage 视图，不调用 ST 计数器。
    const tokenSection = h('div', 'ag-token');
    const tokenHead = h('div', 'ag-token-head');
    tokenHead.append(h('h5', 'ag-section-title', '上下文计量'));
    const tokenBadge = h('span', 'ag-badge ag-token-badge', '计数不可用');
    tokenBadge.id = 'apercus_memory_token_badge';
    tokenHead.append(tokenBadge);
    const tokenLine = h('p', 'ag-token-summary', '正在准备上下文计数…');
    tokenLine.id = 'apercus_memory_token_summary';
    const tokenMeta = h('p', 'ag-note ag-token-meta');
    tokenMeta.id = 'apercus_memory_token_meta';
    const tokenBar = h('div', 'ag-budget-bar');
    tokenBar.setAttribute('role', 'img');
    const tokenBarTrack = h('div', 'ag-budget-track');
    const tokenBarFill = h('div', 'ag-budget-fill');
    tokenBarFill.id = 'apercus_memory_token_bar';
    tokenBarTrack.append(tokenBarFill);
    tokenBar.append(tokenBarTrack);
    const tokenDetails = document.createElement('details');
    tokenDetails.className = 'ag-token-details';
    tokenDetails.open = false;
    const tokenSummary = document.createElement('summary');
    tokenSummary.textContent = '组件分项';
    const tokenBreakdown = h('div', 'ag-token-breakdown');
    tokenBreakdown.id = 'apercus_memory_token_breakdown';
    tokenDetails.append(tokenSummary, tokenBreakdown);
    tokenSection.append(tokenHead, tokenLine, tokenMeta, tokenBar, tokenDetails);

    const entriesTitle = h('h5', 'ag-section-title', '摘要事件');
    const entriesNote = h('p', 'ag-note');
    const entriesList = h('div', 'ag-list');
    const entriesPager = h('div', 'ag-pager');
    const entriesPrev = h('button', 'menu_button ag-btn', '上一页');
    entriesPrev.type = 'button';
    entriesPrev.id = 'apercus_memory_entries_prev';
    const entriesPageNote = h('span', 'ag-note');
    entriesPageNote.id = 'apercus_memory_entries_page';
    const entriesNext = h('button', 'menu_button ag-btn', '下一页');
    entriesNext.type = 'button';
    entriesNext.id = 'apercus_memory_entries_next';
    entriesPager.append(entriesPrev, entriesPageNote, entriesNext);

    const failuresTitle = h('h5', 'ag-section-title', '摘要失败');
    const failuresNote = h('p', 'ag-note');
    const failuresList = h('div', 'ag-list');
    const failuresBlock = h('div', 'ag-mem-failures');
    failuresBlock.hidden = true;
    failuresBlock.append(failuresTitle, failuresNote, failuresList);

    // 长期状态区（状态行、人物名册、分析设置、摘要设置、画像）由 state-panel.mjs
    // 与 profile-panel.mjs 填充。
    const stateMount = h('div');

    const entriesActions = h('div', 'ag-actions');
    const scanButton = h('button', 'menu_button ag-btn', '校验来源');
    scanButton.type = 'button';
    scanButton.title = '扫描已隐藏来源的可见性并核对来源身份。';
    const backfillButton = h('button', 'menu_button ag-btn', '存量回填');
    backfillButton.type = 'button';
    backfillButton.title = '按摘要设置对未覆盖的旧楼层生成摘要（不等待压缩阈值）。';
    entriesActions.append(scanButton, backfillButton);

    const assistantRow = h('div', 'ag-actions');
    const assistantButton = h('button', 'menu_button ag-btn', '记忆助手');
    assistantButton.type = 'button';
    assistantButton.disabled = true;
    const assistantNote = h('span', 'ag-note', '助手写协议接通前不可用。');
    assistantRow.append(assistantButton, assistantNote);

    const boundary = h('p', 'ag-boundary');
    boundary.textContent = '摘要列表支持查看来源原文、编辑摘要与实体、按批次重摘、取消隐藏和重试失败/隐藏；所有写入只经插件元数据写入器并写当前聊天的 chat_metadata；画像只写 extension_settings.apercus_state_profile。不写其他 SillyTavern 设置或 secret。';

    section.append(header, statusLine, recallLine, compressionLine, tokenSection,
        entriesTitle, entriesNote, entriesList, entriesPager, entriesActions,
        failuresBlock, stateMount,
        assistantRow, boundary);

    memEls = {
        section,
        statusLine,
        recallLine,
        compressionLine,
        tokenSection,
        tokenBadge,
        tokenLine,
        tokenMeta,
        tokenBar,
        tokenBarFill,
        tokenDetails,
        tokenBreakdown,
        entriesNote,
        entriesList,
        entriesPager,
        entriesPrev,
        entriesPageNote,
        entriesNext,
        entriesActions,
        failuresBlock,
        failuresNote,
        failuresList,
        scanButton,
        backfillButton,
        stateMount,
        assistantButton,
        assistantNote,
    };
    return section;
}

function liveContext() {
    // Read the live context: a chat switch replaces chat and chat_metadata.
    const context = typeof getContext === 'function' ? getContext() : ctx;
    return isPlainObj(context) ? context : null;
}

async function reloadCurrentChat() {
    const context = liveContext();
    if (!context) throw new Error('context_unavailable');
    for (const name of ['reloadChat', 'reloadCurrentChat', 'reload']) {
        if (typeof context[name] === 'function') {
            await context[name]();
            return;
        }
    }
    if (typeof context.loadChat === 'function') {
        const chatId = typeof context.chatId === 'string' && context.chatId.length > 0
            ? context.chatId
            : (typeof context.getCurrentChatId === 'function' ? context.getCurrentChatId() : null);
        if (typeof chatId !== 'string' || chatId.length === 0) throw new Error('chat_id_unavailable');
        await context.loadChat(chatId);
        return;
    }
    throw new Error('reload_unavailable');
}

function ensureMetadataWriter() {
    if (metadataWriter) return metadataWriter;
    metadataWriter = createMetadataWriter({
        owner: metadataWriterOwner,
        getContext: () => liveContext(),
        request: (payload) => request('/memory/metadata', {
            method: 'POST',
            body: JSON.stringify(payload),
        }),
        reloadChat: () => reloadCurrentChat(),
        getLoadEpoch: () => metadataLoadEpoch,
    });
    return metadataWriter;
}

function currentRequestTokenBudget() {
    return readRequestTokenBudget(liveContext()?.chatMetadata);
}

function buildStatePanel() {
    if (!memEls) return;
    // 数 token 与状态分析都走插件自己的两条固定路由；模型取 B3 模型选择写入的
    // custom_model（与 /plan 同一个来源）。拿不到数或请求失败时钩子如实回答，
    // 运行器因此不发请求或不算成功。
    if (!lastRequestStore) lastRequestStore = createLastRequestStore();
    memoryHooks = createMemoryRequestHooks({
        request,
        currentModel: currentPlanModel,
        lastRequestStore,
        onLoginInvalid: async (result) => {
            if (!isLoginInvalidResult(result)) return;
            // 与 /plan 相同的处置（见 requestPlan）：先强制清空 Custom URL，
            // 再刷新状态。
            await clearCustomUrlAfterLoginClear(true);
            reportLoginInvalid((message) => agToast('warning', message));
        },
    });
    statePanel = createStatePanel({
        h,
        clear,
        toast: agToast,
        getMetadata: () => {
            const metadata = liveContext()?.chatMetadata;
            return isPlainObj(metadata) ? metadata : null;
        },
        getChat: () => {
            const chat = liveContext()?.chat;
            return Array.isArray(chat) ? chat : [];
        },
        getChatKey: () => {
            const context = liveContext();
            return context ? `${context.groupId}|${context.chatId}` : '';
        },
        getEntries: () => {
            const memory = readMemory();
            return isPlainObj(memory) && Array.isArray(memory.entries) ? memory.entries : [];
        },
        // 请求预算是摘要配置里的字段，存在当前聊天的 chat_metadata.apercus_memory.config。
        // 没有或数值不合法时返回空：运行器因此不数也不发，不伪造上限。
        getRequestTokenBudget: currentRequestTokenBudget,
        getAnalysisProfile: () => {
            const read = readProfile(liveContext()?.extensionSettings, 'analysis');
            return read.ok ? read.profile.text : '';
        },
        writeMetadata: async (operation) => {
            const outcome = await ensureMetadataWriter().update(operation);
            if (outcome && outcome.ok === true && outcome.applied === true) {
                if (contextMeter) contextMeter.markStructureChanged('state');
                refreshMemory();
            }
            return outcome;
        },
        ...memoryHooks,
    });
    memEls.stateMount.append(statePanel.root);
    profilePanel = createProfilePanel({
        h,
        clear,
        toast: agToast,
        getExtensionSettings: () => {
            const settings = liveContext()?.extensionSettings;
            return isPlainObj(settings) ? settings : null;
        },
        saveSettings: persistSettings,
        getRequestTokenBudget: currentRequestTokenBudget,
        currentModel: currentPlanModel,
        countRequestTokens: memoryHooks.countRequestTokens,
        requestChat: memoryHooks.requestChat,
    });
    memEls.stateMount.append(profilePanel.root);
}

// 召回搜索的传输前提：只有 Custom 源当前精确指向插件网关 base，并且 ST
// context 可取请求头时才允许发出计数或生成请求。中继 URL、第三方 URL 或
// 设置不可读时都不得读取或发送 api_key_custom。
function searchTransportReady(context = liveContext()) {
    if (!context || typeof context.getRequestHeaders !== 'function') return false;
    const settings = freshChatSettings();
    return Boolean(settings && settings.custom_url === L.GATEWAY_CUSTOM_BASE_URL);
}

// ST 1.17.0 的 Chat Completions 生成端点：召回搜索固定走插件 Custom 源，
// 覆盖 messages/tools/tool_choice，stream:false 取原始 JSON（不经过默认
// extractData 投影，避免丢掉 tool_calls）。不设插件超时，也不重试。
async function generateSearchCompletion(body) {
    const context = liveContext();
    if (!searchTransportReady(context)) {
        return { ok: false, status: 0, json: null };
    }
    if (typeof nativeFetch !== 'function') {
        return { ok: false, status: 0, json: null };
    }
    try {
        const response = await nativeFetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify(body),
        });
        let json = null;
        try {
            json = await response.json();
        } catch {
            json = null;
        }
        return { ok: response.ok === true, status: response.status, json };
    } catch {
        return { ok: false, status: 0, json: null };
    }
}

function currentDraftText() {
    try {
        const input = typeof document !== 'undefined' ? document.getElementById('send_textarea') : null;
        return input && typeof input.value === 'string' ? input.value : '';
    } catch {
        return '';
    }
}

function contextCatalogRevision() {
    const items = state.models && Array.isArray(state.models.items) ? state.models.items : null;
    if (!items) return 'catalog:unavailable';
    if (items.length === 0) return 'catalog:empty';
    return `catalog:${items.map((item) => (
        `${typeof item?.name === 'string' ? item.name : ''}:${Array.isArray(item?.protocol_faces)
            ? item.protocol_faces.join(',') : ''}`
    )).join('|')}`;
}

function contextIdentity() {
    const context = liveContext();
    if (!context) return null;
    const chatId = typeof context.chatId === 'string'
        ? context.chatId
        : (context.chatId !== undefined && context.chatId !== null ? String(context.chatId) : '');
    if (chatId.length === 0) return null;
    const modelId = currentPlanModel();
    if (typeof modelId !== 'string' || modelId.length === 0) return null;
    const groupId = context.groupId !== undefined && context.groupId !== null
        ? String(context.groupId)
        : '';
    const memory = readMemory();
    const epoch = isPlainObj(memory) && Number.isInteger(memory.epoch) && memory.epoch >= 0
        ? memory.epoch
        : 0;
    return {
        chatId: groupId.length > 0 ? `${groupId}:${chatId}` : chatId,
        modelId,
        catalogRevision: contextCatalogRevision(),
        epoch,
    };
}

function contextComponents() {
    const components = [];
    const settings = freshChatSettings();
    if (settings) {
        const promptTexts = [];
        const prompts = Array.isArray(settings.prompts) ? settings.prompts : [];
        const promptById = new Map();
        for (const prompt of prompts) {
            if (isPlainObj(prompt) && typeof prompt.identifier === 'string') {
                promptById.set(prompt.identifier, prompt);
            }
        }
        const order = Array.isArray(settings.prompt_order)
            && Array.isArray(settings.prompt_order[0]?.order)
            ? settings.prompt_order[0].order
            : null;
        if (order) {
            for (const entry of order) {
                if (!isPlainObj(entry) || entry.enabled !== true) continue;
                const prompt = promptById.get(entry.identifier);
                if (!prompt || prompt.marker === true) continue;
                if (typeof prompt.content === 'string' && prompt.content.length > 0) {
                    promptTexts.push(prompt.content);
                }
            }
        } else {
            for (const prompt of prompts) {
                if (!isPlainObj(prompt) || prompt.marker === true) continue;
                if (typeof prompt.content === 'string' && prompt.content.length > 0) {
                    promptTexts.push(prompt.content);
                }
            }
        }
        if (typeof settings.system_prompt === 'string' && settings.system_prompt.length > 0) {
            promptTexts.unshift(settings.system_prompt);
        }
        if (promptTexts.length > 0) {
            components.push({ id: 'preset', kind: 'preset', text: promptTexts.join('\n') });
        }
    }
    const context = liveContext();
    const metadata = context?.chatMetadata;
    if (isPlainObj(metadata)) {
        const built = buildStateBlocks({
            metadata,
            chat: Array.isArray(context.chat) ? context.chat : [],
        });
        if (built.ok && isPlainObj(built.blocks)) {
            for (const [id, text] of Object.entries(built.blocks)) {
                if (typeof text === 'string') {
                    components.push({ id: `state:${id}`, kind: 'state', text });
                }
            }
        }
        const characters = metadata.apercus_memory && Array.isArray(metadata.apercus_memory.characters)
            ? metadata.apercus_memory.characters
            : [];
        if (characters.length > 0) {
            const lines = [];
            for (const character of characters) {
                if (!isPlainObj(character) || typeof character.name !== 'string') continue;
                const aliases = Array.isArray(character.aliases)
                    ? character.aliases.filter((alias) => typeof alias === 'string')
                    : [];
                lines.push(aliases.length > 0 ? `${character.name}（${aliases.join('、')}）` : character.name);
            }
            if (lines.length > 0) {
                components.push({ id: 'roster', kind: 'roster', text: lines.join('\n') });
            }
        }
    }
    return components;
}

function projectCountRequest(request) {
    if (!isPlainObj(request) || typeof request.model !== 'string' || request.model.length === 0
        || !Array.isArray(request.messages) || request.messages.length === 0) {
        return null;
    }
    const projected = { model: request.model, messages: request.messages };
    for (const key of ['tools', 'tool_choice', 'response_format']) {
        if (Object.hasOwn(request, key)) projected[key] = request[key];
    }
    return projected;
}

function syncContextIdentity() {
    const identity = contextIdentity();
    const key = identity ? JSON.stringify(identity) : '';
    if (key === lastContextIdentityKey) return false;
    lastContextIdentityKey = key;
    if (contextMeter) contextMeter.markStructureChanged('identity');
    return true;
}

function isPluginPromptKey(key) {
    return key === 'apercus_recall' || key.startsWith('apercus_state_');
}

function snapshotPluginPrompts(context) {
    const prompts = context && context.extensionPrompts;
    if (!isPlainObj(prompts)) return null;
    const snapshot = new Map();
    for (const [key, value] of Object.entries(prompts)) {
        if (!isPluginPromptKey(key)) continue;
        snapshot.set(key, isPlainObj(value) ? { ...value } : value);
    }
    return snapshot;
}

function restorePluginPrompts(context, snapshot) {
    const prompts = context && context.extensionPrompts;
    if (!isPlainObj(prompts) || !snapshot) return;
    for (const key of Object.keys(prompts)) {
        if (isPluginPromptKey(key) && !snapshot.has(key)) delete prompts[key];
    }
    for (const [key, value] of snapshot) {
        prompts[key] = isPlainObj(value) ? { ...value } : value;
    }
}

let hostScriptPromise = null;

// Optional ST 1.19.1 script module export `isGenerating`, used only as a
// read-only guard. When unavailable, fall back to conservative DOM markers.
function loadHostScriptModule() {
    if (!hostScriptPromise) {
        let loading;
        try {
            loading = import('/script.js');
        } catch {
            loading = Promise.resolve(null);
        }
        hostScriptPromise = Promise.resolve(loading).catch(() => null);
    }
    return hostScriptPromise;
}

function domIndicatesGenerating() {
    try {
        if (typeof document === 'undefined' || !document) return false;
        const body = document.body;
        if (body) {
            if (body.dataset && body.dataset.generating === 'true') return true;
            if (typeof body.getAttribute === 'function'
                && body.getAttribute('data-generating') === 'true') return true;
        }
        const stop = typeof document.getElementById === 'function'
            ? document.getElementById('mes_stop')
            : null;
        if (!stop) return false;
        if (stop.hidden === true) return false;
        const inline = stop.style && typeof stop.style.display === 'string' ? stop.style.display : '';
        if (inline && inline.toLowerCase() !== 'none') return true;
        if (typeof window !== 'undefined' && window && typeof window.getComputedStyle === 'function') {
            const computed = window.getComputedStyle(stop);
            const display = computed && typeof computed.display === 'string' ? computed.display : '';
            if (display && display.toLowerCase() !== 'none') return true;
        }
        return false;
    } catch {
        return false;
    }
}

async function hostIsGenerating() {
    let moduleGenerating = false;
    const script = await loadHostScriptModule();
    if (script && typeof script.isGenerating === 'function') {
        try {
            moduleGenerating = script.isGenerating() === true;
        } catch {
            moduleGenerating = false;
        }
    }
    // A false module result never hides a visible DOM generating marker.
    return moduleGenerating || domIndicatesGenerating();
}

function chatContextMatches(context, snapshot) {
    return Boolean(context)
        && context.chatId === snapshot.chatId
        && context.groupId === snapshot.groupId
        && context.characterId === snapshot.characterId
        && context.chat === snapshot.chat;
}

async function restoreHostCharacterId(expected, target = null) {
    const matchesTarget = () => target === null || chatContextMatches(liveContext(), target);
    const current = liveContext();
    if (!matchesTarget()) return false;
    if (current && current.characterId === expected) return true;
    const script = await loadHostScriptModule();
    if (!script || typeof script.setCharacterId !== 'function') return false;
    // Recheck after the async module load: never mutate a newly switched chat.
    if (!matchesTarget()) return false;
    try {
        if (liveContext()?.characterId !== expected) script.setCharacterId(expected);
    } catch {
        return false;
    }
    const refreshed = liveContext();
    return Boolean(refreshed && refreshed.characterId === expected && matchesTarget());
}

async function requestOfficialPreview() {
    const context = liveContext();
    if (!context || typeof context.generate !== 'function') return null;
    const groupId = context.groupId;
    if (groupId !== undefined && groupId !== null && String(groupId).length > 0) {
        // ST dry-run mutates the current group member characterId and does not
        // expose a safe restore path; keep group calibration explicitly local.
        return null;
    }
    if (!contextIdentity()) return null;
    if (await hostIsGenerating()) return null;
    const active = liveContext();
    if (!active || typeof active.generate !== 'function') return null;
    if (active.groupId !== undefined && active.groupId !== null && String(active.groupId).length > 0) {
        return null;
    }
    const identity = contextIdentity();
    if (!identity) return null;
    const startTarget = {
        chatId: active.chatId,
        groupId: active.groupId,
        characterId: active.characterId,
        chat: active.chat,
    };
    const promptSnapshot = snapshotPluginPrompts(active);
    if (promptSnapshot === null) return null;
    const beforeCharacterId = active.characterId;
    const before = dryRunSeq;
    const runtime = memoryFeature && memoryFeature.runtime;
    if (runtime && typeof runtime.setCalibrationDryRun === 'function') {
        runtime.setCalibrationDryRun(true);
    }
    let failed = false;
    try {
        // ST 1.19.1 dry-run assembles preset/worldbook messages without a model
        // call. It only calibrates the preview; actual usage comes from the
        // observer's apercus metadata on the real response.
        await active.generate('normal', {}, true);
    } catch {
        failed = true;
    } finally {
        if (runtime && typeof runtime.setCalibrationDryRun === 'function') {
            runtime.setCalibrationDryRun(false);
        }
        const afterTarget = liveContext();
        if (chatContextMatches(afterTarget, startTarget)) {
            try {
                restorePluginPrompts(afterTarget || active, promptSnapshot);
            } catch {
                failed = true;
            }
            try {
                if (!(await restoreHostCharacterId(beforeCharacterId, startTarget))) failed = true;
            } catch {
                failed = true;
            }
        } else {
            // Chat switched mid-dry-run: restore neither prompts nor
            // characterId on the new chat, and discard the official result.
            failed = true;
        }
    }
    if (failed) return null;
    const afterContext = liveContext();
    if (!chatContextMatches(afterContext, startTarget)) return null;
    if (afterContext.characterId !== beforeCharacterId) return null;
    if (dryRunSeq === before || !latestDryRunRequest) return null;
    const current = contextIdentity();
    if (!current || current.modelId !== identity.modelId || current.chatId !== identity.chatId) return null;
    const request = projectCountRequest(latestDryRunRequest);
    if (!request || request.model !== current.modelId) return null;
    return { request, dryRun: true };
}

function ensureContextMeter() {
    if (contextMeter) return contextMeter;
    contextMeter = createContextMeter({
        getIdentity: contextIdentity,
        getChat: () => {
            const chat = liveContext()?.chat;
            return Array.isArray(chat) ? chat : [];
        },
        getComponents: contextComponents,
        getDraft: currentDraftText,
        getRecallReserve: () => (
            memoryFeature && typeof memoryFeature.getRecallReserve === 'function'
                ? memoryFeature.getRecallReserve()
                : 0
        ),
        getRecallReserveSnapshot: () => (
            memoryFeature && typeof memoryFeature.getRecallReserveSnapshot === 'function'
                ? memoryFeature.getRecallReserveSnapshot()
                : 0
        ),
        getContextTokenBudget: () => {
            const memory = readMemory();
            if (!isPlainObj(memory) || !isPlainObj(memory.config)) return undefined;
            return memory.config.contextTokenBudget;
        },
        getTriggerRatio: () => {
            const memory = readMemory();
            if (!isPlainObj(memory) || !isPlainObj(memory.config)) return undefined;
            return memory.config.compressionTriggerRatio;
        },
        getPreviewRequest: requestOfficialPreview,
        countOfficialPreview: (request, options) => {
            const projected = projectCountRequest(request);
            if (!projected || !memoryHooks) {
                return { status: 'unavailable', reason: 'request_invalid' };
            }
            return memoryHooks.estimator.countRequestTokens(projected, {
                model: isPlainObj(options) && typeof options.model === 'string'
                    ? options.model
                    : projected.model,
                source: 'gateway',
            });
        },
        lastRequestStore,
        onUpdate: (view) => {
            state.contextMeter = {
                used: Number.isInteger(view?.total) ? view.total : null,
                max: Number.isInteger(view?.budget) ? view.budget : null,
            };
            renderContextMeter(view);
        },
    });
    // 打字不逐键计数；失焦时只重建本地预览，不触发官方预检校准。
    const onDraftFocusOut = () => {
        if (!contextMeter) return;
        void contextMeter.refreshLocalNow({ calibrate: false }).catch(() => undefined);
    };
    const draftInput = typeof document !== 'undefined' && typeof document.getElementById === 'function'
        ? document.getElementById('send_textarea')
        : null;
    if (draftInput && typeof draftInput.addEventListener === 'function') {
        draftInput.addEventListener('focusout', onDraftFocusOut);
    } else if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('focusout', (event) => {
            const target = event && event.target;
            if (target && target.id === 'send_textarea') onDraftFocusOut();
        });
    }
    const identity = contextIdentity();
    lastContextIdentityKey = identity ? JSON.stringify(identity) : '';
    void contextMeter.refreshLocalNow({ calibrate: false }).catch(() => undefined);
    return contextMeter;
}

function ensureFetchObserver() {
    if (contextObserver) return contextObserver;
    const prior = globalThis[Symbol.for('apercus.gateway.fetchObserver')];
    if (prior && typeof prior.uninstall === 'function') {
        try { prior.uninstall(); } catch { /* ignore stale module wrapper */ }
    }
    if (!lastRequestStore) lastRequestStore = createLastRequestStore();
    ensureContextMeter();
    const observer = createFetchObserver({
        fetchImpl: nativeFetch,
        getIdentity: contextIdentity,
        onRequestPaired: (pairing) => {
            if (contextMeter) void Promise.resolve(contextMeter.noteRequestPaired(pairing)).catch(() => undefined);
        },
        onUsage: (event) => {
            if (contextMeter) void Promise.resolve(contextMeter.recordActualUsage(event)).catch(() => undefined);
        },
    });
    try {
        observer.install(globalThis);
        globalThis[Symbol.for('apercus.gateway.fetchObserver')] = observer;
    } catch {
        // Observation is best-effort; plugin requests already bypass the wrapper.
    }
    contextObserver = observer;
    return observer;
}

function handleContextChatChanged() {
    latestDryRunRequest = null;
    dryRunSeq += 1;
    if (contextObserver) contextObserver.reset();
    if (contextMeter) contextMeter.handleChatChanged();
    const identity = contextIdentity();
    lastContextIdentityKey = identity ? JSON.stringify(identity) : '';
    renderContextMeter();
}

function buildMemoryFeature() {
    if (!memEls || !memoryHooks || memoryFeature) return;
    if (!lastRequestStore) lastRequestStore = createLastRequestStore();
    ensureContextMeter();
    ensureFetchObserver();
    const script = {
        syncMesToSwipe: nativeSyncMesToSwipe,
        extension_prompt_types: nativePromptTypes,
        extension_prompt_roles: nativePromptRoles,
    };
    if (typeof nativeHideChatMessageRange === 'function') {
        script.hideChatMessageRange = nativeHideChatMessageRange;
    }
    let st;
    try {
        st = createStAdapter({
            getContext: () => {
                refreshCtx();
                return ctx;
            },
            script,
        });
    } catch {
        // 宿主缺少 ST 1.17.0 记忆运行所需接口时保持面板只读，不假装已启用。
        return;
    }
    try {
        memoryFeature = createMemoryFeature({
            st,
            getMetadata: () => {
                const metadata = liveContext()?.chatMetadata;
                return isPlainObj(metadata) ? metadata : null;
            },
            getExtensionSettings: () => {
                const settings = liveContext()?.extensionSettings;
                return isPlainObj(settings) ? settings : null;
            },
            metadataWriter: ensureMetadataWriter(),
            saveChat: async () => {
                const context = liveContext();
                if (context && typeof context.saveChat === 'function') {
                    await context.saveChat();
                }
            },
            hooks: memoryHooks,
            currentModel: currentPlanModel,
            generate: generateSearchCompletion,
            searchTransportReady: () => searchTransportReady(),
            getFixedTokens: () => (
                contextMeter ? contextMeter.getFixedTokens() : { ok: false, reason: 'unavailable' }
            ),
            getRecallReserve: () => (
                memoryFeature && typeof memoryFeature.getRecallReserve === 'function'
                    ? memoryFeature.getRecallReserve()
                    : 0
            ),
            getDraft: currentDraftText,
            onGenerationStarted: (type, options, dryRun) => {
                if (contextObserver) contextObserver.onGenerationStarted(type, options, dryRun);
            },
            onCompletionPromptReady: () => {},
            onGenerateAfterData: (generateData, dryRun) => {
                onGenerateAfterData(generateData, dryRun);
            },
            onGenerationFinished: () => {
                if (contextObserver) contextObserver.disarm();
            },
            onCompressionResult: (result, mode) => {
                if (mode !== 'auto') return;
                const message = compressionPauseMessage(result);
                if (message) agToast('warning', message);
            },
            onChange: () => {
                if (contextMeter) contextMeter.markStructureChanged('memory');
                refreshMemory();
                if (profilePanel) profilePanel.refresh();
            },
        });
        const started = memoryFeature.start().catch(() => undefined);
        void started.then(() => {
            if (!memoryFeature) return null;
            if (!isMemoryChatLoaded()) return null;
            const feature = memoryFeature;
            const recallRecovery = typeof feature.invalidateSearchingRecall === 'function'
                ? Promise.resolve(feature.invalidateSearchingRecall()).catch(() => null)
                : Promise.resolve(null);
            return recallRecovery.then(() => {
                if (!memoryFeature || !isMemoryChatLoaded()) return null;
                return runMemoryReloadPass();
            });
        }).catch(() => undefined);
    } catch {
        memoryFeature = null;
    }
}

function isMemoryChatLoaded() {
    const context = liveContext();
    if (!isPlainObj(context)) return false;
    if (typeof context.chatId !== 'string' || context.chatId.length === 0) return false;
    if (!Array.isArray(context.chat)) return false;
    return isPlainObj(context.chatMetadata);
}

function compressionPauseMessage(result) {
    if (!result || typeof result.pauseReason !== 'string') return null;
    const count = Number.isInteger(result.unresolvedEntries) ? result.unresolvedEntries : 0;
    const countText = count > 0 ? `${count} 条` : '';
    if (result.pauseReason === 'unresolved_false_entry_retry_hide') {
        return `记忆压缩有 ${countText}Entry 未完成隐藏；已保留 false Entry 供重试隐藏，不会解除已隐藏楼层，也不会自动重新调用模型。请稍后重试隐藏或运行「校验来源」。`;
    }
    if (result.pauseReason === 'unresolved_entries_marked_stale') {
        return `记忆压缩有 ${countText}Entry 未能完成隐藏，已取消本次隐藏并标为待重摘；下次自动压缩会重做这些来源。`;
    }
    if (result.pauseReason === 'unresolved_false_entry_unhide_failed') {
        return `记忆压缩有 ${countText}未完成隐藏的 false Entry；取消本次隐藏未全部成功，已保留原 false Entry。请返回该聊天后重试重摘，已隐藏来源需先手动取消隐藏，或由后续可见性扫描修复（校验只修复已隐藏但 Entry 仍为 false 的来源，不会修复仍可见的 false 来源）。`;
    }
    if (result.pauseReason === 'unresolved_false_entry_context_changed') {
        return `记忆压缩留下 ${countText}未完成隐藏的 false Entry；聊天已切换或消息已变化，已停止后续写入并保留原 false Entry。请返回原聊天后重摘或运行「校验来源」；已隐藏来源需先手动取消隐藏，或由后续可见性扫描修复（校验只修复已隐藏但 Entry 仍为 false 的来源，不会修复仍可见的 false 来源）。`;
    }
    if (result.pauseReason === 'unresolved_false_entry_write_failed') {
        return `记忆压缩有 ${countText}未完成隐藏的 false Entry，状态写入失败；已保留原 false Entry，请检查聊天存储后返回该聊天重试重摘，或运行「校验来源」核对。已隐藏来源需先手动取消隐藏，或由后续可见性扫描修复（校验只修复已隐藏但 Entry 仍为 false 的来源，不会修复仍可见的 false 来源）。`;
    }
    if (result.pauseReason === 'compression_write_context_changed') {
        return '记忆压缩在写入期间遇到聊天切换或消息变化，已停止后续写入；请返回原聊天后重摘或运行「校验来源」核对。已隐藏来源需先手动取消隐藏，或由后续可见性扫描修复；校验不会修复仍可见的 false 来源，可见来源需要重摘。';
    }
    if (result.pauseReason === 'unresolved_false_entry_visibility_repair') {
        return `记忆压缩留下 ${countText}未完成隐藏的 false Entry；请返回该聊天后重摘这些来源，或先手动取消隐藏；运行「校验来源」可修复已隐藏但 Entry 仍为 false 的可见性状态，不会修复仍可见的 false 来源。`;
    }
    if (result.pauseReason === 'entry_false_write_failed') {
        return '记忆压缩的 Entry 首次持久化失败，已停止隐藏；请检查聊天存储后返回该聊天重试。';
    }
    return '记忆压缩未完成隐藏写入；请返回该聊天后重试重摘，或运行「校验来源」核对（校验不修复仍可见的 false 来源）。';
}

function entryActionErrorText(reason) {
    if (reason === 'rev_conflict' || reason === 'entry_changed') return '摘要已被其他操作修改，未保存；请刷新后重试。';
    if (reason === 'metadata_conflict') return '元数据发生冲突，操作未完成；已重新加载当前聊天。';
    if (reason === 'context_changed' || reason === 'context_unavailable') return '聊天已切换，操作已中止。';
    if (reason === 'source_conflict') return '来源仍被其他有效摘要覆盖，未取消隐藏。';
    if (reason === 'coordinate_mismatch' || reason === 'source_changed') return '来源楼层身份已变化，未执行操作。';
    if (reason === 'metadata_write_failed' || reason === 'metadata_invalid') return '元数据写入失败，操作未完成。';
    return '操作未完成。';
}

function handleEntrySources(entryId) {
    if (entrySourcesView && entrySourcesView.loaded && entrySourcesView.entryId === entryId) {
        entrySourcesView = null;
        refreshMemory();
        return;
    }
    if (!memoryFeature || typeof memoryFeature.getEntrySources !== 'function') {
        agToast('warning', '记忆运行器未启动，无法查看来源原文。');
        return;
    }
    Promise.resolve(memoryFeature.getEntrySources(entryId)).then((result) => {
        entrySourcesView = { ...(result || {}), entryId, loaded: true };
        refreshMemory();
    }).catch(() => {
        agToast('warning', '来源原文读取失败。');
    });
}

function handleEntryEditStart(entryId) {
    const memory = readMemory();
    const raw = memory && Array.isArray(memory.entries)
        ? memory.entries.find((entry) => isPlainObj(entry) && entry.id === entryId)
        : null;
    if (!raw) {
        agToast('warning', '找不到要编辑的摘要事件。');
        return;
    }
    entrySourcesView = null;
    entryEditDraft = {
        entryId,
        expectedRev: raw.rev,
        s: typeof raw.s === 'string' ? raw.s : '',
        entitiesText: JSON.stringify(Array.isArray(raw.entities) ? raw.entities : [], null, 2),
        error: '',
    };
    refreshMemory();
}

function handleEntryEditSave(entryId) {
    if (!entryEditDraft || entryEditDraft.entryId !== entryId) return;
    const memory = readMemory();
    const raw = memory && Array.isArray(memory.entries)
        ? memory.entries.find((entry) => isPlainObj(entry) && entry.id === entryId)
        : null;
    if (!raw) {
        entryEditDraft.error = '找不到要编辑的摘要事件。';
        refreshMemory();
        return;
    }
    if (!memoryFeature || typeof memoryFeature.patchEntry !== 'function') {
        entryEditDraft.error = '记忆运行器未启动，未保存。';
        refreshMemory();
        return;
    }
    if (entryEditDraft.sInput && typeof entryEditDraft.sInput.value === 'string') {
        entryEditDraft.s = entryEditDraft.sInput.value;
    }
    if (entryEditDraft.eInput && typeof entryEditDraft.eInput.value === 'string') {
        entryEditDraft.entitiesText = entryEditDraft.eInput.value;
    }
    const checked = MP.validateEntryEditDraft({
        entry: raw,
        expectedRev: entryEditDraft.expectedRev,
        draft: { s: entryEditDraft.s, entities: entryEditDraft.entitiesText },
    });
    if (!checked.ok) {
        entryEditDraft.error = MP.entryEditErrorText(checked.errors);
        refreshMemory();
        return;
    }
    const input = {
        id: entryId,
        expectedRev: entryEditDraft.expectedRev,
        s: entryEditDraft.s,
        entitiesText: entryEditDraft.entitiesText,
    };
    entryEditDraft.pending = true;
    Promise.resolve(memoryFeature.patchEntry(input)).then((result) => {
        if (result && result.ok) {
            entryEditDraft = null;
            agToast('success', '摘要已保存。');
        } else if (entryEditDraft && entryEditDraft.entryId === entryId) {
            entryEditDraft.pending = false;
            entryEditDraft.error = result && Array.isArray(result.errors) && result.errors.length > 0
                ? MP.entryEditErrorText(result.errors)
                : entryActionErrorText(result && result.reason);
        }
        refreshMemory();
    }).catch(() => {
        if (entryEditDraft && entryEditDraft.entryId === entryId) {
            entryEditDraft.pending = false;
            entryEditDraft.error = '保存失败，摘要未改动。';
        }
        refreshMemory();
    });
}

function resummarizeResultMessage(result) {
    if (result && result.ok) {
        return { kind: 'success', text: `已按批次重摘并隐藏 ${result.floors ?? 0} 个来源楼层。` };
    }
    const kind = result && result.kind;
    if (kind === 'busy') return { kind: 'warning', text: '已有摘要任务在运行，请稍后再试。' };
    if (kind === 'batch_not_found') return { kind: 'info', text: '找不到该批次的摘要事件。' };
    if (kind === 'coordinate_mismatch' || kind === 'source_changed') {
        return { kind: 'warning', text: '部分来源楼层身份已变化，重摘已取消，旧 Entry 保留。' };
    }
    if (kind === 'hide_failed' || kind === 'old_entry_cleanup_failed') {
        return {
            kind: 'warning',
            text: '重摘未完成隐藏：新 Entry 保留为未隐藏状态，旧 Entry 未清理；请核对后再次重摘或取消隐藏。',
        };
    }
    if (kind === 'model_unavailable' || kind === 'config_unavailable') {
        return { kind: 'warning', text: '摘要设置或模型不可用，未调用模型。' };
    }
    if (kind === 'invalid_output') return { kind: 'warning', text: '模型输出无效，重摘未完成，旧 Entry 保留。' };
    if (kind === 'metadata_conflict') return { kind: 'warning', text: entryActionErrorText('metadata_conflict') };
    if (kind === 'context_changed') return { kind: 'warning', text: entryActionErrorText('context_changed') };
    return { kind: 'warning', text: '重摘没有完成，旧 Entry 保留；请稍后重试。' };
}

function handleResummarizeBatch(batchId) {
    if (!memoryFeature || typeof memoryFeature.resummarizeBatch !== 'function') {
        agToast('warning', '记忆运行器未启动，无法重摘。');
        return;
    }
    agToast('info', '正在按批次重摘，请稍候…');
    Promise.resolve(memoryFeature.resummarizeBatch(batchId)).then((result) => {
        const message = resummarizeResultMessage(result);
        agToast(message.kind, message.text);
        refreshMemory();
    }).catch(() => {
        agToast('warning', '重摘没有完成，旧 Entry 保留。');
        refreshMemory();
    });
}

function openUnhideDialog(entryId) {
    const dialog = h('dialog', 'ag-dialog');
    const title = h('h4', 'ag-title', '取消隐藏');
    const body = h('div', 'ag-dialog-body');
    const line = h('p', 'ag-dialog-line',
        '取消隐藏会恢复该摘要来源楼层的可见性，写入 excluded 墓碑并将摘要保留为待重摘；不会删除摘要，也不会改动属于其他摘要或用户手动隐藏的楼层。确认继续？');
    body.append(line);
    const actions = h('div', 'ag-dialog-actions');
    const confirm = h('button', 'menu_button ag-btn', '确认取消隐藏');
    confirm.type = 'button';
    const cancel = h('button', 'menu_button ag-btn', '取消');
    cancel.type = 'button';
    actions.append(confirm, cancel);
    dialog.append(title, body, actions);
    document.body.append(dialog);
    const cleanup = () => {
        try { dialog.close(); } catch { /* stub */ }
        if (dialog.parentElement && typeof dialog.parentElement.removeChild === 'function') {
            dialog.parentElement.removeChild(dialog);
        }
    };
    cancel.addEventListener('click', cleanup);
    dialog.addEventListener('cancel', cleanup);
    confirm.addEventListener('click', () => {
        cleanup();
        handleUnhideEntry(entryId);
    });
    if (typeof dialog.showModal === 'function') dialog.showModal();
}

function handleUnhideEntry(entryId) {
    if (!memoryFeature || typeof memoryFeature.unhideEntry !== 'function') {
        agToast('warning', '记忆运行器未启动，无法取消隐藏。');
        return;
    }
    Promise.resolve(memoryFeature.unhideEntry(entryId)).then((result) => {
        if (result && result.ok) {
            agToast('success', '已取消隐藏并写入 excluded 墓碑；摘要保留为待重摘。');
        } else if (result && result.kind === 'source_conflict') {
            agToast('warning', entryActionErrorText('source_conflict'));
        } else if (result && result.kind === 'unhide_failed') {
            agToast('warning', result.restored
                ? '取消隐藏失败，已回滚已解除隐藏的楼层；摘要保持原状。'
                : (result.restoreFailed
                    ? '取消隐藏失败，楼层已回滚，但摘要恢复失败；摘要保留为待重摘并写入 excluded，请运行校验来源确认。'
                    : (result.unresolved
                        ? '取消隐藏失败，部分楼层回滚未确认；摘要已标为待重摘并写入 excluded，请运行校验来源确认。'
                        : '取消隐藏失败，已回滚已解除隐藏的楼层；摘要已标为待重摘并写入 excluded。')));
        } else if (result && result.committed === true && result.flagResetFailed === true) {
            agToast('warning', '已取消隐藏，但未清理待重摘摘要的隐藏标记；请运行校验来源确认。');
        } else if (result && (result.kind === 'metadata_write_failed' || result.kind === 'metadata_conflict')) {
            agToast('warning', result.kind === 'metadata_conflict'
                ? entryActionErrorText('metadata_conflict')
                : '元数据写入失败，取消隐藏未完成；来源隐藏状态未改动。');
        } else if (result && result.committed === true
            && (result.kind === 'context_changed' || result.kind === 'context_unavailable')) {
            agToast('warning', '聊天已切换，取消隐藏已中止；原聊天的摘要已标为待重摘并写入 excluded，部分楼层状态未确认，请返回原聊天运行校验来源确认。');
        } else if (result && (result.kind === 'context_changed' || result.kind === 'context_unavailable')) {
            agToast('warning', entryActionErrorText('context_changed'));
        } else {
            agToast('warning', entryActionErrorText(result && result.kind));
        }
        refreshMemory();
    }).catch(() => {
        agToast('warning', '取消隐藏未完成，摘要保留不变。');
        refreshMemory();
    });
}

function retryFailureResultMessage(result) {
    if (result && result.ok) {
        return { kind: 'success', text: `失败批次已重试并完成摘要（${result.floors ?? 0} 个楼层）。` };
    }
    const kind = result && result.kind;
    if (kind === 'failure_source_changed') {
        return { kind: 'warning', text: '失败记录对应的楼层已变化，已丢弃该失败记录，未调用模型。' };
    }
    if (kind === 'failure_invalid') {
        return { kind: 'warning', text: '失败记录无效，已丢弃，未调用模型。' };
    }
    if (kind === 'invalid_output' || kind === 'request_failed') {
        return {
            kind: 'warning',
            text: result && result.recorded
                ? '重试仍然失败；失败记录已保留，未自动重新发送，请稍后手动重试。'
                : '重试仍然失败，未自动重新发送，请稍后手动重试。',
        };
    }
    if (kind === 'hide_failed') {
        return { kind: 'warning', text: '重试已生成摘要但未完成隐藏：Entry 保留为未隐藏状态，请稍后重试隐藏或取消隐藏。' };
    }
    if (kind === 'busy') return { kind: 'warning', text: '已有摘要任务在运行，请稍后再试。' };
    if (kind === 'metadata_conflict') return { kind: 'warning', text: entryActionErrorText('metadata_conflict') };
    if (kind === 'context_changed') return { kind: 'warning', text: entryActionErrorText('context_changed') };
    if (kind === 'model_unavailable' || kind === 'config_unavailable') {
        return { kind: 'warning', text: '摘要设置或模型不可用，未调用模型。' };
    }
    return { kind: 'warning', text: '失败重试没有完成，失败记录保留；不会自动重新发送。' };
}

function handleRetryFailure(failureId) {
    if (!memoryFeature || typeof memoryFeature.retryFailure !== 'function') {
        agToast('warning', '记忆运行器未启动，无法重试失败批次。');
        return;
    }
    agToast('info', '正在按失败记录重试，请稍候…');
    Promise.resolve(memoryFeature.retryFailure(failureId)).then((result) => {
        const message = retryFailureResultMessage(result);
        agToast(message.kind, message.text);
        refreshMemory();
    }).catch(() => {
        agToast('warning', '失败重试没有完成；不会自动重新发送。');
        refreshMemory();
    });
}

function retryHideResultMessage(result) {
    if (result && result.ok) return { kind: 'success', text: '重试隐藏完成，Entry 已写入隐藏成功。' };
    const kind = result && result.kind;
    if (kind === 'hide_failed') {
        return {
            kind: 'warning',
            text: '重试隐藏未完成：false Entry 已保留并已持久化，未写入隐藏成功；未调用摘要模型，可稍后再次重试隐藏。',
        };
    }
    if (kind === 'not_eligible') {
        if (result && result.reason === 'hidden_flag_mismatch') {
            return { kind: 'warning', text: '该 Entry 的 hiddenByMemory:true 来源当前已可见（可能被原生取消隐藏），未执行重试隐藏；请运行校验来源或重摘。' };
        }
        return { kind: 'warning', text: '该 Entry 当前不满足重试隐藏条件（仅待隐藏且来源仍可见的 Entry 可重试）。' };
    }
    if (kind === 'metadata_conflict') return { kind: 'warning', text: entryActionErrorText('metadata_conflict') };
    if (kind === 'context_changed') return { kind: 'warning', text: entryActionErrorText('context_changed') };
    if (kind === 'metadata_write_failed') {
        return { kind: 'warning', text: '重试隐藏前的 false Entry 持久化失败，已停止隐藏；未调用摘要模型。' };
    }
    return { kind: 'warning', text: '重试隐藏没有完成，false Entry 保留；未调用摘要模型。' };
}

function handleRetryHideEntry(entryId) {
    if (!memoryFeature || typeof memoryFeature.retryHideEntry !== 'function') {
        agToast('warning', '记忆运行器未启动，无法重试隐藏。');
        return;
    }
    Promise.resolve(memoryFeature.retryHideEntry(entryId)).then((result) => {
        const message = retryHideResultMessage(result);
        agToast(message.kind, message.text);
        refreshMemory();
    }).catch(() => {
        agToast('warning', '重试隐藏没有完成，false Entry 保留；未调用摘要模型。');
        refreshMemory();
    });
}

function handleMemoryScan() {
    if (!memoryFeature) {
        agToast('warning', '记忆运行器未启动，无法校验来源。');
        return;
    }
    const reconcile = typeof memoryFeature.reconcileReload === 'function'
        ? memoryFeature.reconcileReload
        : memoryFeature.scanVisibility;
    Promise.resolve(reconcile.call(memoryFeature)).then((result) => {
        refreshMemory();
        if (result && result.ok) {
            const stale = Array.isArray(result.staleEntryIds) ? result.staleEntryIds.length : 0;
            const repaired = Array.isArray(result.markedHiddenIds) ? result.markedHiddenIds.length : 0;
            if (stale > 0) {
                agToast('warning', `已校验来源：${stale} 条摘要因来源被取消隐藏而标为待重摘。`);
            } else if (repaired > 0) {
                agToast('warning', `已校验来源：修复了 ${repaired} 处已隐藏但 Entry 仍为 false 的可见性状态。`);
            } else {
                agToast('success', '已校验来源。');
            }
        } else {
            agToast('warning', '来源校验没有完成，当前聊天数据可能无效。');
        }
    }).catch(() => {
        agToast('warning', '来源校验没有完成。');
    });
}

function handleMemoryBackfill() {
    if (!memoryFeature) {
        agToast('warning', '记忆运行器未启动，无法执行存量回填。');
        return;
    }
    if (memEls) memEls.backfillButton.disabled = true;
    Promise.resolve(memoryFeature.runBackfill()).then((result) => {
        refreshMemory();
        if (result && typeof result.pauseReason === 'string') {
            const message = compressionPauseMessage(result);
            if (message) agToast('warning', message);
        } else if (result && result.ok) {
            if (result.skipped === 'paused') {
                agToast('warning', '存在未处理的摘要失败，已暂停自动摘要；请先重试失败批次。');
            } else if (result.skipped === 'count_unavailable') {
                agToast('warning', '计数不可用，存量回填没有调用模型。');
            } else if (result.batchesRun > 0) {
                agToast('success', `存量回填完成 ${result.batchesRun} 批。`);
            } else {
                agToast('info', '没有需要回填的楼层。');
            }
        } else if (result && result.skipped) {
            agToast('info', '当前没有执行回填。');
        } else {
            agToast('warning', '存量回填没有完成，请稍后重试。');
        }
    }).catch(() => {
        agToast('warning', '存量回填没有完成。');
    }).finally(() => {
        if (memEls) memEls.backfillButton.disabled = false;
    });
}

function readMemory() {
    // Read the live context: a chat switch can replace chat_metadata.
    const context = typeof getContext === 'function' ? getContext() : ctx;
    const metadata = context && context.chatMetadata;
    const memory = metadata && typeof metadata === 'object' ? metadata.apercus_memory : null;
    return memory && typeof memory === 'object' ? memory : null;
}

function renderEntrySources(entryId) {
    const view = entrySourcesView;
    if (!view || view.entryId !== entryId) return null;
    const wrap = h('div', 'ag-mem-sources');
    if (!view.ok) {
        wrap.append(h('p', 'ag-note ag-warn', entryActionErrorText(view.reason)));
        return wrap;
    }
    const sources = Array.isArray(view.sources) ? view.sources : [];
    if (sources.length === 0) {
        wrap.append(h('p', 'ag-note', '没有可显示来源。'));
        return wrap;
    }
    for (const source of sources) {
        const meta = [`#${source.messageid}`, source.role || '未知'];
        if (source.exists === false) meta.push('楼层已不存在');
        else if (source.visible === true) meta.push('当前可见');
        else meta.push('当前隐藏');
        if (source.manuallyHidden === true) meta.push('手动隐藏');
        if (source.hiddenByMemory === true) meta.push('插件隐藏');
        if (source.isSystem === true) meta.push('系统楼层');
        const block = h('div', 'ag-mem-source');
        block.append(h('span', 'ag-mem-reason', meta.join(' · ')));
        const text = h('div', 'ag-mem-source-text');
        text.textContent = typeof source.text === 'string' && source.text.length > 0
            ? source.text
            : '（无原文）';
        block.append(text);
        wrap.append(block);
    }
    return wrap;
}

function renderEntryEditForm(entryId) {
    const draft = entryEditDraft;
    if (!draft || draft.entryId !== entryId) return null;
    const form = h('div', 'ag-form ag-mem-edit');
    const sLabel = h('label', 'ag-field');
    sLabel.append(h('span', 'ag-note', '摘要 s'));
    const sInput = document.createElement('textarea');
    sInput.id = `apercus_memory_entry_s_${entryId}`;
    sInput.value = draft.s;
    sInput.className = 'ag-mem-edit-input';
    sInput.setAttribute('aria-label', '摘要 s');
    sInput.addEventListener('input', () => {
        if (entryEditDraft && entryEditDraft.entryId === entryId) entryEditDraft.s = sInput.value;
    });
    sLabel.append(sInput);
    draft.sInput = sInput;
    const eLabel = h('label', 'ag-field');
    eLabel.append(h('span', 'ag-note', '实体 entities（JSON 数组）'));
    const eInput = document.createElement('textarea');
    eInput.id = `apercus_memory_entry_entities_${entryId}`;
    eInput.value = draft.entitiesText;
    eInput.className = 'ag-mem-edit-input';
    eInput.setAttribute('aria-label', '实体 entities');
    eInput.addEventListener('input', () => {
        if (entryEditDraft && entryEditDraft.entryId === entryId) {
            entryEditDraft.entitiesText = eInput.value;
        }
    });
    eLabel.append(eInput);
    draft.eInput = eInput;
    form.append(sLabel, eLabel);
    if (draft.error) form.append(h('p', 'ag-note ag-warn', draft.error));
    const actions = h('div', 'ag-actions');
    const save = h('button', 'menu_button ag-btn', '保存');
    save.type = 'button';
    save.id = `apercus_memory_entry_save_${entryId}`;
    save.disabled = draft.pending === true;
    save.addEventListener('click', () => handleEntryEditSave(entryId));
    const cancel = h('button', 'menu_button ag-btn', '取消');
    cancel.type = 'button';
    cancel.id = `apercus_memory_entry_cancel_${entryId}`;
    cancel.addEventListener('click', () => {
        entryEditDraft = null;
        refreshMemory();
    });
    actions.append(save, cancel);
    form.append(actions);
    return form;
}

function refreshMemory() {
    if (!memEls) return;
    syncContextIdentity();
    renderContextMeter();
    const memory = readMemory();

    const recall = MP.recallView(memory ? memory.recall : null);
    memEls.recallLine.textContent = `召回：${recall.label}${recall.detail ? ` · ${recall.detail}` : ''}`;

    const compression = MP.compressionView({
        failures: memory ? memory.failures : null,
        remainingUnits: 0,
        lastCompression: memory ? memory.lastCompression : null,
    });
    memEls.compressionLine.textContent = compression.text;

    const view = MP.entriesPanelView(memory, {
        page: entriesPage,
        pageSize: MP.ENTRIES_PAGE_SIZE,
    });
    entriesPage = view.page;
    const context = liveContext();
    const chat = context && Array.isArray(context.chat) ? context.chat : null;
    const rawEntries = memory && Array.isArray(memory.entries) ? memory.entries : [];
    clear(memEls.entriesList);
    for (const row of view.rows) {
        const rawEntry = rawEntries.find((entry) => isPlainObj(entry) && entry.id === row.id);
        const item = h('div', `ag-mem-item${row.status === 'ok' ? '' : ' ag-mem-off'}`);
        const top = h('div', 'ag-mem-top');
        top.append(h('span', 'ag-mem-name', row.summary || row.id));
        top.append(h('span', `ag-mem-badge${row.status === 'ok' ? '' : ' ag-mem-badge-dim'}`, row.statusLabel));
        item.append(top);
        item.append(h('span', 'ag-mem-reason', `${row.sourceCount} 个来源 · rev ${row.rev ?? '?'}`));

        const actions = h('div', 'ag-mem-actions');
        const viewButton = h('button', 'menu_button ag-btn ag-mem-action', '查看原文');
        viewButton.type = 'button';
        viewButton.id = `apercus_memory_entry_view_${row.id}`;
        viewButton.addEventListener('click', () => handleEntrySources(row.id));
        const editButton = h('button', 'menu_button ag-btn ag-mem-action', '编辑');
        editButton.type = 'button';
        editButton.id = `apercus_memory_entry_edit_${row.id}`;
        editButton.addEventListener('click', () => handleEntryEditStart(row.id));
        const resummarizeButton = h('button', 'menu_button ag-btn ag-mem-action', '重摘');
        resummarizeButton.type = 'button';
        resummarizeButton.id = `apercus_memory_entry_resummarize_${row.id}`;
        resummarizeButton.addEventListener('click', () => handleResummarizeBatch(row.batchId));
        actions.append(viewButton, editButton, resummarizeButton);
        const canUnhide = rawEntry && row.status === 'ok'
            && Array.isArray(rawEntry.sources)
            && rawEntry.sources.some((source) => source.hiddenByMemory === true);
        if (canUnhide) {
            const unhideButton = h('button', 'menu_button ag-btn ag-mem-action', '取消隐藏');
            unhideButton.type = 'button';
            unhideButton.id = `apercus_memory_entry_unhide_${row.id}`;
            unhideButton.addEventListener('click', () => openUnhideDialog(row.id));
            actions.append(unhideButton);
        }
        if (rawEntry && chat && MP.canRetryHideEntry(rawEntry, chat)) {
            const retryHideButton = h('button', 'menu_button ag-btn ag-mem-action', '重试隐藏');
            retryHideButton.type = 'button';
            retryHideButton.id = `apercus_memory_entry_retry_hide_${row.id}`;
            retryHideButton.addEventListener('click', () => handleRetryHideEntry(row.id));
            actions.append(retryHideButton);
        }
        item.append(actions);
        const sourceBlock = renderEntrySources(row.id);
        if (sourceBlock) item.append(sourceBlock);
        const editForm = renderEntryEditForm(row.id);
        if (editForm) item.append(editForm);
        memEls.entriesList.append(item);
    }
    memEls.entriesNote.textContent = view.total === 0
        ? '当前聊天没有摘要事件。'
        : `共 ${view.total} 条${view.invalid > 0 ? ` · 忽略 ${view.invalid} 条无效数据` : ''}`;
    memEls.entriesPrev.disabled = !view.hasPrev;
    memEls.entriesNext.disabled = !view.hasNext;
    memEls.entriesPageNote.textContent = `第 ${view.page} / ${view.pageCount} 页 · 每页 ${view.pageSize} 条`;
    memEls.entriesPager.hidden = view.pageCount <= 1;

    const failures = MP.failuresView(memory);
    clear(memEls.failuresList);
    for (const failure of failures.rows) {
        const item = h('div', 'ag-mem-item ag-mem-off ag-mem-failure');
        const top = h('div', 'ag-mem-top');
        top.append(h('span', 'ag-mem-name', `${failure.kindLabel} · ${failure.messageRange}`));
        top.append(h('span', 'ag-mem-badge ag-mem-badge-dim', failure.id));
        item.append(top);
        const actions = h('div', 'ag-mem-actions');
        if (failure.canRetry) {
            const retryButton = h('button', 'menu_button ag-btn ag-mem-action', '重试');
            retryButton.type = 'button';
            retryButton.id = `apercus_memory_failure_retry_${failure.id}`;
            retryButton.addEventListener('click', () => handleRetryFailure(failure.id));
            actions.append(retryButton);
        }
        item.append(actions);
        memEls.failuresList.append(item);
    }
    memEls.failuresBlock.hidden = failures.total === 0 && failures.invalid === 0;
    memEls.failuresNote.textContent = failures.total === 0
        ? (failures.invalid > 0 ? `忽略 ${failures.invalid} 条无效失败记录。` : '当前没有失败记录。')
        : `共 ${failures.total} 条失败记录${failures.invalid > 0 ? ` · 忽略 ${failures.invalid} 条无效数据` : ''}；重试不会自动重复发送。`;

    memEls.statusLine.textContent = memory
        ? '摘要事件来自当前聊天。'
        : '当前聊天还没有摘要事件。';
    if (statePanel) statePanel.refresh();
}

function buildQuickButton() {
    const button = h('button', 'menu_button ag-quick');
    button.type = 'button';
    button.id = 'apercus_gateway_quick';
    button.title = 'Apercus Gateway 状态、模型与额度';
    button.setAttribute('aria-label', 'Apercus Gateway');
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', 'apercus_gateway_popover');
    button.setAttribute('aria-expanded', 'false');
    const label = h('span', 'ag-quick-label', 'Apercus');
    button.append(label);
    button.addEventListener('click', togglePopover);
    return button;
}

function buildPopover() {
    const root = h('div', 'ag-popover');
    root.id = 'apercus_gateway_popover';
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'false');
    root.setAttribute('aria-labelledby', 'apercus_gateway_popover_title');

    const head = h('div', 'ag-pop-head');
    const title = h('strong', 'ag-pop-title', 'Apercus Gateway');
    title.id = 'apercus_gateway_popover_title';
    const dot = h('span', 'ag-dot ag-dot-unknown');
    dot.setAttribute('aria-hidden', 'true');
    const close = h('button', 'menu_button ag-pop-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭悬浮窗');
    head.append(title, dot, close);

    const status = h('p', 'ag-pop-status', '正在读取插件状态…');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    const modelsTitle = h('h5', 'ag-section-title', '模型');
    const modelSelect = h('select', 'text_pole ag-model-select ag-pop-model-select');
    modelSelect.id = 'apercus_gateway_popover_model';
    modelSelect.setAttribute('aria-label', '选择模型（Custom 源）');
    modelSelect.disabled = true;
    const modelsNote = h('p', 'ag-note', '登录后可用。');
    modelSelect.addEventListener('change', () => onModelSelectChange(modelSelect));

    const quotaLine = h('div', 'ag-pop-quota');
    const quotaLabel = h('span', 'ag-quota-label', '当前剩余额度');
    const quotaValue = h('span', 'ag-quota-value', '—');
    quotaValue.id = 'apercus_gateway_popover_quota';
    quotaLine.append(quotaLabel, quotaValue);

    const foot = h('div', 'ag-pop-foot');
    const refresh = h('button', 'menu_button ag-btn', '刷新');
    refresh.type = 'button';
    const panelButton = h('button', 'menu_button ag-btn', '完整面板');
    panelButton.type = 'button';
    foot.append(refresh, panelButton);

    root.append(head, status, modelsTitle, modelSelect, modelsNote, quotaLine, foot);
    document.body.append(root);

    close.addEventListener('click', () => closePopover(true));
    refresh.addEventListener('click', () => { void refreshPopover(); });
    panelButton.addEventListener('click', () => {
        closePopover(false);
        openPanel();
    });

    return { root, dot, status, close, modelSelect, modelsNote, quotaLabel, quotaValue, refresh };
}

function togglePopover() {
    if (popoverOpen) closePopover(true);
    else openPopover();
}

function openPopover() {
    if (!els || !els.popover || popoverOpen) return;
    popoverOpen = true;
    els.popover.root.hidden = false;
    els.quick.setAttribute('aria-expanded', 'true');
    positionPopover();
    // 不从 renderStatus 重画：初次 /status 在途时，状态与错误都为空，失败
    // 分支会把「正在读取插件状态…」覆盖成「未知错误」。直接沿用面板当前
    // 文案，响应回来后再由 renderStatus 的包装同步。
    syncPopoverStatus();
    renderModels();
    renderBalance();
    els.popover.close.focus({ preventScroll: true });
    document.addEventListener('pointerdown', onPopoverPointerDown, true);
    // 捕获阶段先于 ST 注册在 document 上的 keydown（Escape 会关编辑器/停止生成）。
    window.addEventListener('keydown', onPopoverKeydown, true);
    window.addEventListener('resize', positionPopover);
    // 打开只刷新 /status：/models、/balance、/account-summary 与 /keys 共用
    // 60 次/分限流，反复开合浮层不应把额度打光；需要最新数据时点「刷新」。
    void refreshStatus();
}

function closePopover(returnFocus) {
    if (!els || !els.popover || !popoverOpen) return;
    popoverOpen = false;
    els.popover.root.hidden = true;
    els.quick.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onPopoverPointerDown, true);
    window.removeEventListener('keydown', onPopoverKeydown, true);
    window.removeEventListener('resize', positionPopover);
    if (returnFocus && typeof els.quick.focus === 'function') {
        els.quick.focus({ preventScroll: true });
    }
}

function onPopoverPointerDown(event) {
    // 确认弹窗打开时，点弹窗里的按钮不是「点悬浮窗外」。
    if ((modelDialog && modelDialog.open) || (infoDialog && infoDialog.open)) return;
    if (!els || !els.popover) return;
    const target = event.target;
    if (target && (els.popover.root.contains(target) || (els.quick && els.quick.contains(target)))) {
        return;
    }
    closePopover(false);
}

function onPopoverKeydown(event) {
    if (event.key !== 'Escape') return;
    // Escape 先交给已打开的确认/说明弹窗；否则会连悬浮窗一起关掉。
    if ((modelDialog && modelDialog.open) || (infoDialog && infoDialog.open)) return;
    event.preventDefault();
    event.stopPropagation();
    closePopover(true);
}

function positionPopover() {
    if (!els || !els.popover || els.popover.root.hidden) return;
    const bar = document.getElementById('leftSendForm');
    const anchor = bar || els.quick;
    const rect = anchor && typeof anchor.getBoundingClientRect === 'function'
        ? anchor.getBoundingClientRect()
        : null;
    const style = els.popover.root.style;
    let space;
    if (rect && rect.top > 0) {
        const aboveSpace = rect.top - POPOVER_EDGE_GAP_PX - POPOVER_VIEWPORT_MARGIN_PX;
        const belowTop = Math.round(rect.bottom + POPOVER_EDGE_GAP_PX);
        const belowSpace = window.innerHeight - belowTop - POPOVER_VIEWPORT_MARGIN_PX;
        if (aboveSpace < POPOVER_MIN_ABOVE_PX && belowSpace > aboveSpace) {
            // 输入栏被拖到顶部附近时上方放不下：翻到输入栏下方，避免 0 高不可见。
            style.top = `${Math.max(POPOVER_EDGE_GAP_PX, belowTop)}px`;
            style.bottom = 'auto';
            space = belowSpace;
        } else {
            const bottom = Math.max(
                POPOVER_EDGE_GAP_PX,
                Math.round(window.innerHeight - rect.top + POPOVER_EDGE_GAP_PX),
            );
            style.bottom = `${bottom}px`;
            style.top = 'auto';
            space = aboveSpace;
        }
    } else {
        const bottom = POPOVER_FALLBACK_BOTTOM_PX;
        style.bottom = `${bottom}px`;
        style.top = 'auto';
        space = window.innerHeight - bottom - POPOVER_VIEWPORT_MARGIN_PX;
    }
    // 不设固定下限：空间不足时按所在一侧收缩，避免把关闭按钮推出屏幕。
    const maxHeight = Math.max(
        0,
        Math.min(space, Math.round(window.innerHeight * POPOVER_MAX_HEIGHT_RATIO)),
    );
    style.maxHeight = `${maxHeight}px`;
}

function syncPopoverStatus() {
    if (!els || !els.popover) return;
    els.popover.status.textContent = els.statusLine.textContent;
    els.popover.dot.className = els.dot.className;
}

function modelOptionsSignature(select) {
    return JSON.stringify(Array.from(select.children)
        .filter((child) => child.tagName === 'OPTION')
        .map((option) => [option.value, option.textContent, option.disabled]));
}

function syncPopoverModels() {
    if (!els || !els.popover) return;
    const source = els.modelsSelect;
    const target = els.popover.modelSelect;
    // 只在选项真的变化时重建：周期 /status 刷新也会走到这里，无差别重建会把
    // 用户正打开的原生下拉关掉。禁用态/选中值单独同步，不触发重建。
    if (modelOptionsSignature(source) !== modelOptionsSignature(target)) {
        clear(target);
        for (const option of Array.from(source.children)) {
            if (option.tagName !== 'OPTION') continue;
            const copy = document.createElement('option');
            copy.value = option.value;
            copy.textContent = option.textContent;
            copy.disabled = option.disabled;
            target.append(copy);
        }
    }
    if (target.value !== source.value) target.value = source.value;
    const locked = source.disabled || state.popoverRefreshPending;
    if (target.disabled !== locked) target.disabled = locked;
    els.popover.modelsNote.textContent = els.modelsNote.textContent;
    els.popover.modelsNote.className = els.modelsNote.className;
}

function syncPopoverQuota() {
    if (!els || !els.popover) return;
    els.popover.quotaLabel.textContent = els.quotaPreviewLabel.textContent;
    els.popover.quotaValue.textContent = els.quotaPreviewValue.textContent;
    els.popover.quotaValue.className = els.quotaPreviewValue.className;
}

async function refreshPopover() {
    if (!els || !els.popover || state.popoverRefreshPending || els.popover.refresh.disabled) return;
    state.popoverRefreshPending = true;
    els.popover.refresh.disabled = true;
    // 立即锁定下拉：/status 等待期间也不得选中随后可能被新目录移除的模型。
    syncPopoverModels();
    try {
        await refreshStatus();
        await Promise.all([refreshModels(), refreshBalance(), refreshAccountSummary()]);
    } finally {
        state.popoverRefreshPending = false;
        els.popover.refresh.disabled = false;
        syncPopoverModels();
    }
}

function attach() {
    const events = (ctx && ctx.eventTypes) || {};
    ensureMetadataWriter();
    // A chat load starts a new load epoch: any in-flight metadata response is
    // discarded before the panels or runtime react to the event.
    if (ctx && ctx.eventSource && typeof ctx.eventSource.on === 'function') {
        for (const name of ['CHAT_CHANGED', 'CHAT_LOADED']) {
            if (events[name]) ctx.eventSource.on(events[name], () => {
                metadataLoadEpoch += 1;
                ensureMetadataWriter().noteChatLoaded();
            });
        }
    }
    const settings = document.getElementById('extensions_settings')
        || document.getElementById('extensions_settings2')
        || document.body;
    const built = buildPanel();
    built.root.append(buildMemoryPanel());
    settings.append(built.root);
    els = built;
    buildStatePanel();
    buildMemoryFeature();
    if (memEls) {
        memEls.scanButton.addEventListener('click', handleMemoryScan);
        memEls.backfillButton.addEventListener('click', handleMemoryBackfill);
        memEls.entriesPrev.addEventListener('click', () => {
            if (entriesPage > 1) {
                entriesPage -= 1;
                refreshMemory();
            }
        });
        memEls.entriesNext.addEventListener('click', () => {
            entriesPage += 1;
            refreshMemory();
        });
    }

    if (ctx && ctx.eventSource && typeof ctx.eventSource.on === 'function') {
        for (const name of ['CHAT_CHANGED', 'CHAT_LOADED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_DELETED', 'GENERATION_ENDED']) {
            if (events[name]) ctx.eventSource.on(events[name], () => {
                if (name === 'CHAT_CHANGED' || name === 'CHAT_LOADED') {
                    entriesPage = 1;
                    entrySourcesView = null;
                    entryEditDraft = null;
                }
                refreshMemory();
                if (profilePanel) profilePanel.refresh();
            });
        }
        // 结构变化先更新本地预览；typing 事件不订阅、不计数。600ms 防抖与
        // 官方预览校准限频由 context-meter 统一负责。
        for (const name of ['PRESET_CHANGED', 'WORLDINFO_UPDATED',
            'WORLDINFO_SETTINGS_UPDATED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_DELETED',
            'MESSAGE_EDITED', 'MESSAGE_SWIPED', 'GENERATION_ENDED']) {
            if (events[name]) ctx.eventSource.on(events[name], () => {
                if (contextMeter) contextMeter.markStructureChanged(name);
            });
        }
        if (events.GENERATION_STARTED) {
            // First handler: a real generation waits only for the in-flight
            // calibration dry-run preview stage (never for the untimed
            // /memory/count network request). Official count continues in the
            // background and is discarded if structure/identity changes.
            // Dry-run events pass immediately.
            const generationGate = async (type, options, dryRun) => {
                if (dryRun === true) return;
                if (!contextMeter) return;
                contextMeter.markStructureChanged('GENERATION_STARTED');
                if (typeof contextMeter.waitForCalibrationPreview === 'function') {
                    await contextMeter.waitForCalibrationPreview();
                } else if (typeof contextMeter.waitForCalibration === 'function') {
                    await contextMeter.waitForCalibration();
                }
            };
            if (typeof ctx.eventSource.makeFirst === 'function') {
                ctx.eventSource.makeFirst(events.GENERATION_STARTED, generationGate);
            } else {
                ctx.eventSource.on(events.GENERATION_STARTED, generationGate);
            }
        }
        // 长期状态：切聊或加载聊天后丢弃在途结果；生成结束后按间隔触发一次分析。
        // CHAT_CHANGED 的监听由 ST await；返回状态世代写回，避免它在下一
        // 次 CHAT_LOADED 已递增加载 epoch 后才完成而被丢弃。
        for (const name of ['CHAT_CHANGED', 'CHAT_LOADED']) {
            if (events[name]) ctx.eventSource.on(events[name], () => {
                handleContextChatChanged();
                if (statePanel) return statePanel.chatChanged();
            });
        }
        if (events.GENERATION_ENDED) {
            ctx.eventSource.on(events.GENERATION_ENDED, () => {
                if (statePanel) void statePanel.afterGeneration();
            });
        }
        if (events.SETTINGS_UPDATED) {
            ctx.eventSource.on(events.SETTINGS_UPDATED, () => {
                syncContextIdentity();
                renderContextMeter();
            });
        }
    }
    refreshMemory();

    const leftSendForm = document.getElementById('leftSendForm');
    const quick = buildQuickButton();
    if (leftSendForm && leftSendForm.parentElement) {
        leftSendForm.parentElement.insertBefore(quick, leftSendForm.nextSibling);
    } else {
        quick.hidden = true;
    }
    els.quick = quick;
    els.popover = buildPopover();

    buildInfoDialog();
    buildModelDialog();
    renderAntitrunc();
    void refreshStatus();
}

function buildInfoDialog() {
    infoDialog = document.createElement('dialog');
    infoDialog.className = 'ag-dialog';
    const title = h('h4', 'ag-title', 'Apercus Gateway 边界说明');
    title.id = 'apercus_gateway_info_title';
    infoDialog.setAttribute('aria-labelledby', title.id);
    const body = h('div', 'ag-dialog-body');
    for (const line of [
        '状态、Key 列表、模型目录和额度来自同源插件 /api/plugins/apercus-gateway（网关 v1.35 查询面），只读展示。',
        '连接 Apercus：插件服务端发起网关连接请求，浏览器打开固定网关域（gateway.apercus.ai）的官方授权页；用户在网页上允许后插件自动完成连接。登录有效期最长 30 天，到期需重新网页授权；断开插件请到门户“退出所有酒馆插件”。',
        '“已授权”不等于“已连接”：酒馆连接状态以酒馆自身结果为准；连接成功后插件不会另设判定。',
        'Key 列表只显示名称、脱敏标识和状态，不含明文 key；插件不提供手填 key 输入框，也不使用共享 key。',
        '选择模型：chat 面确认后 UI 写 custom_url=https://api.apercus.ai/v1 与 custom_model 并保存，再由插件服务端把当前网关 key 写入酒馆 Custom 源凭据（api_key_custom）；非 chat 面 UI 先调用服务端 prepare，再保存固定回环 relay URL 与模型，最后由服务端经 /relay-sync 写入 relay credential（插件服务端生成的本地回环 bearer 凭据，不是网关 key，浏览器不接触明文）。只有服务端明确拒绝（4xx 或完全未写）才回滚 custom_url/custom_model；写入部分成功、超时或其他 5xx 视为结果未知，保留目标 URL 并提示重试/退出登录清理，不回滚到可能已收到凭据的第三方源。只有用户在弹窗中确认“切换为 Custom”且服务端成功后，才通过酒馆原生切换入口改 chat_completion_source（不会偷偷改 source）。Custom 源 URL 由酒馆自行追加 /chat/completions。',
        '计量：余额与 H/K 只展示；K 为毫率，仅作说明，插件不做追加额计算。上下文用量为估算值，按 H 的 90%/100% 着色，不参与计费判定。',
        '防截断分节（默认关闭）：手动生成节名单需要已授权与模型；一次 /plan 调用会消耗少量额度。注入只改本次请求副本、不写回酒馆设置：custom_include_body 的 apercus_antitrunc 两键，加上 custom_exclude_body 里追加的工具类字段（tools、tool_choice、response_format、json_schema、functions、function_call）。节名单与分层明文保存在扩展设置，不含任何凭据。',
        '生成节名单会把预设设置与条目内容原样发送到固定数据面域名 api.apercus.ai，不做脱敏、不剔除字段，预设里不要放凭据。超出上限的部分会被截断，不放进去。',
        '网关 key 与插件登录凭据只写 SillyTavern 服务端密钥库（按用户目录隔离）；浏览器不保存、不回显任何原始 key 或登录凭据。',
        '按 SillyTavern 1.17.0 源码核对（2026-11-23），并在本地 1.17.0 实例做过安装加载冒烟（非验收）；不声明支持其他版本。',
    ]) {
        body.append(h('p', 'ag-dialog-line', line));
    }
    const close = h('button', 'menu_button ag-btn', '关闭');
    close.type = 'button';
    infoDialog.append(title, body, close);
    document.body.append(infoDialog);

    close.addEventListener('click', () => infoDialog.close());
    infoDialog.addEventListener('close', () => {
        if (infoOpener && typeof infoOpener.focus === 'function') infoOpener.focus();
        infoOpener = null;
    });
}

function openInfo(opener) {
    if (!infoDialog) return;
    infoOpener = opener || null;
    if (!infoDialog.open) infoDialog.showModal();
    const close = infoDialog.querySelector('button');
    if (close) close.focus();
}

// ===== B3 模型选择：确认弹窗 =====
// 点选目录行 → 确认弹窗（模型名 + 是否切换 source 的明确说明）。取消不写任何
// 设置；确认后先调服务端 /apply-model 写 Custom 源 key，成功后才由 UI 写
// custom_url / custom_model /（确认过的）chat_completion_source。
function buildModelDialog() {
    modelDialog = document.createElement('dialog');
    modelDialog.className = 'ag-dialog';
    const title = h('h4', 'ag-title', '选择模型');
    title.id = 'apercus_gateway_model_title';
    modelDialog.setAttribute('aria-labelledby', title.id);
    const body = h('div', 'ag-dialog-body');
    modelDialogLine = h('p', 'ag-dialog-line');
    modelDialogSourceLine = h('p', 'ag-dialog-line');
    modelDialogRelayLine = h('p', 'ag-dialog-line');
    modelDialogRelayLine.hidden = true;
    const noteLine = h('p', 'ag-dialog-line', 'chat 面：确认后 UI 先写 custom_url 与 custom_model 并保存，再由插件服务端把网关 key 写入酒馆 Custom 源（浏览器不显示、不保存明文 key）。非 chat 面：UI 先调用服务端 prepare，再保存固定回环 relay URL 与模型，最后由服务端经 /relay-sync 写入 relay credential（浏览器不接触明文）。服务端明确拒绝时回滚这两个设置；结果未知（部分写入/超时/其他错误）时保留目标 URL 并提示重试或退出登录清理，不回滚到可能已收到凭据的第三方源。“已授权”不等于“已连接”，连接结果以酒馆自身状态为准；目录展示不代表协议适配已接通。');
    body.append(modelDialogLine, modelDialogSourceLine, modelDialogRelayLine, noteLine);
    const actions = h('div', 'ag-dialog-actions');
    modelDialogConfirm = h('button', 'menu_button ag-btn', '确认选择');
    modelDialogConfirm.type = 'button';
    modelDialogCancel = h('button', 'menu_button ag-btn', '取消');
    modelDialogCancel.type = 'button';
    actions.append(modelDialogConfirm, modelDialogCancel);
    modelDialog.append(title, body, actions);
    document.body.append(modelDialog);

    modelDialogCancel.addEventListener('click', () => {
        // I3：同步作废在途确认——close 事件的派发是异步任务，/apply-model
        // 响应可能先到；不能等 close 事件才识别“用户已取消”。
        modelRequestSeq += 1;
        modelDialog.close();
        // 下拉框在确认前已被用户改成待选模型；取消后回到当前模型。
        renderModels();
    });
    modelDialog.addEventListener('cancel', () => {
        // Esc 关闭：cancel 事件先于 close 派发，同样作废在途确认。
        modelRequestSeq += 1;
    });
    modelDialogConfirm.addEventListener('click', () => { void applyModelSelection(); });
    modelDialog.addEventListener('close', () => {
        // I3：关闭弹窗即作废在途确认（等待 /apply-model 返回后不得再切源）。
        modelRequestSeq += 1;
        // Esc/点遮罩关闭时同样把下拉框还原到当前已接入模型。
        renderModels();
        if (modelOpener && typeof modelOpener.focus === 'function') modelOpener.focus();
        modelOpener = null;
        modelDialogName = null;
        modelDialogFace = null;
        modelDialogSwitchSource = false;
    });
}

function modelChoiceFor(name) {
    if (!state.models || !Array.isArray(state.models.items)) return null;
    const item = state.models.items.find((entry) => entry.name === name);
    if (!item) return null;
    return L.faceForModelChoice(item, state.status);
}

function modelCatalogStatus(name) {
    // 未授权优先：登录状态已变化时直接拒绝，不提示“等待目录刷新”。
    if (!L.isAuthorized(state.status)) return 'auth';
    if (state.modelsPending || state.popoverRefreshPending) return 'pending';
    if (!state.models) return 'error';
    const choice = modelChoiceFor(name);
    return choice && !choice.disabled ? 'ok' : 'unavailable';
}

function onModelSelectChange(select) {
    const name = select.value;
    // 刷新在途或目录里已没有/不可接入时一律不弹确认框；确认时还会再复核一次。
    if (modelCatalogStatus(name) !== 'ok') {
        renderModels();
        return;
    }
    openModelDialog(name, select);
}

function openModelDialog(modelName, opener) {
    if (!modelDialog || !modelDialogLine) return;
    const settings = freshChatSettings();
    if (!settings) {
        agToast('warning', '无法读取酒馆对话补全设置，模型选择不可用。');
        renderModels();
        return;
    }
    const choice = modelChoiceFor(modelName);
    if (!choice || choice.disabled || !choice.face) {
        agToast('warning', '模型协议面不可用，请刷新模型目录后重试。');
        renderModels();
        return;
    }
    modelOpener = opener || null;
    modelDialogName = modelName;
    modelDialogFace = choice.face;
    modelRequestSeq += 1;
    modelDialogSwitchSource = settings.chat_completion_source !== 'custom';
    modelDialogLine.textContent = `模型：${modelName}（协议面：${choice.face}）`;
    modelDialogSourceLine.textContent = modelDialogSwitchSource
        ? '当前对话补全源不是 Custom；确认后将切换对话补全源为 Custom（仅此处确认后才切换）。'
        : '当前对话补全源已是 Custom；确认后不改动 source。';
    if (choice.face !== 'chat') {
        const baseUrl = L.relayBaseUrlForFace(choice.face);
        modelDialogRelayLine.hidden = false;
        modelDialogRelayLine.textContent = `非 chat 面将写入 custom_url=${baseUrl}、custom_model=${modelName}；凭据种类：relay credential（插件服务端生成的本地回环 bearer 凭据，不是网关 key，浏览器不接触明文）。确认后会删除 ST api_key_custom 中插件自有的旧网关 key/旧 relay 条目（绑定信封保留网关 key 供切回 chat）；若存在第三方 Custom URL 或非插件 api_key_custom 条目，服务端会拒绝且不修改，请先自行清空。P0 仅支持纯文本：不支持工具/图片/reasoning/memory 检索；默认作者注/世界书 system 注入会 400，custom_prompt_post_processing 必须为 NONE；ST 可能附带 seed、reasoning_effort、verbosity、logprobs/top_logprobs 等字段，P0 会固定 400。`;
    } else {
        modelDialogRelayLine.hidden = true;
        modelDialogRelayLine.textContent = '';
    }
    modelDialogConfirm.disabled = false;
    modelDialogConfirm.textContent = '确认选择';
    if (!modelDialog.open) modelDialog.showModal();
    modelDialogConfirm.focus();
}

// U1：确认后的设置写入顺序 = 先写 custom_url/custom_model 并保存，再调
// /apply-model 让服务端写 api_key_custom；服务端失败则回滚这两个键到原值。
// source 切换只在服务端确认成功后发生，且走 ST 原生入口（#chat_completion_source
// 的 change 处理器）；无 jQuery 的极简环境才直接赋值（同样只在确认后）。
function snapshotModelSettings(settings) {
    return {
        customUrl: Object.hasOwn(settings, 'custom_url') ? settings.custom_url : undefined,
        customUrlOwn: Object.hasOwn(settings, 'custom_url'),
        customModel: Object.hasOwn(settings, 'custom_model') ? settings.custom_model : undefined,
        customModelOwn: Object.hasOwn(settings, 'custom_model'),
    };
}

function restoreModelSettings(settings, snapshot) {
    if (snapshot.customUrlOwn) settings.custom_url = snapshot.customUrl;
    else delete settings.custom_url;
    if (snapshot.customModelOwn) settings.custom_model = snapshot.customModel;
    else delete settings.custom_model;
}

// G2：真正落盘的保存。ST 1.17.0 saveSettings 内部吞掉失败（只 toast），唯一
// 可观测的成功信号是它 await 的 SETTINGS_UPDATED 事件；监听器在保存前复位，
// 保存调用结束后仍未见到事件就按“未确认保存”处理（不请求服务端写 key）。
// 没有 script.js saveSettings 的环境才退回 saveSettingsDebounced + 短延迟，
// 并标记 uncertain（不再声称已落盘）。
let settingsUpdatedSeen = false;
let settingsUpdatedListenerBound = false;

function ensureSettingsUpdatedListener() {
    if (settingsUpdatedListenerBound) return;
    const events = ctx && ctx.event_types;
    if (isPlainObj(events) && typeof events.SETTINGS_UPDATED === 'string'
        && ctx.eventSource && typeof ctx.eventSource.on === 'function') {
        ctx.eventSource.on(events.SETTINGS_UPDATED, () => { settingsUpdatedSeen = true; });
        settingsUpdatedListenerBound = true;
    }
}

async function persistSettings() {
    const nativeSave = typeof nativeSaveSettings === 'function' ? nativeSaveSettings : null;
    if (nativeSave) {
        ensureSettingsUpdatedListener();
        settingsUpdatedSeen = false;
        try {
            await nativeSave();
        } catch {
            return { ok: false, uncertain: false, reason: 'save_failed' };
        }
        if (settingsUpdatedListenerBound) {
            return settingsUpdatedSeen
                ? { ok: true, uncertain: false }
                : { ok: false, uncertain: false, reason: 'save_unconfirmed' };
        }
        // 事件类型缺失（非 1.17 宿主）：await 仍是唯一可用的顺序保证。
        return { ok: true, uncertain: true };
    }
    if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
        try {
            ctx.saveSettingsDebounced();
        } catch {
            return { ok: false, uncertain: false, reason: 'save_failed' };
        }
        await new Promise((resolve) => { window.setTimeout(resolve, 250); });
        return { ok: true, uncertain: true };
    }
    return { ok: false, uncertain: false, reason: 'save_unavailable' };
}

function saveSettingsDebouncedLocal() {
    if (ctx && typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
}

function getJQuery() {
    const candidates = [
        globalThis.window && globalThis.window.jQuery,
        globalThis.window && globalThis.window.$,
        globalThis.jQuery,
        globalThis.$,
    ];
    for (const candidate of candidates) {
        if (typeof candidate === 'function') return candidate;
    }
    return null;
}

// G6：ST 1.17.0 openai.js:5262 的 #model_custom_select change 处理器会把
// value 写回 oai_settings.custom_model。切源前/后同步该原生控件，避免 ST 的
// 源切换重填列表后把 custom_model 重置成别的模型；若同步不生效，切源完成后
// 再复核并重写 custom_model。
function syncNativeCustomModelSelect(model) {
    if (typeof model !== 'string' || model.length === 0) return false;
    const jq = getJQuery();
    if (jq) {
        try {
            const select = jq('#model_custom_select');
            if (select && (typeof select.length !== 'number' || select.length > 0)) {
                select.val(model).trigger('change');
                return true;
            }
        } catch {
            // 原生入口异常时尝试 DOM 兜底。
        }
    }
    // 无 jQuery 的极简宿主：直接赋值并派发 change（仍只在用户确认+服务端
    // 成功后执行）。
    try {
        const doc = globalThis.document;
        const element = doc && typeof doc.getElementById === 'function'
            ? doc.getElementById('model_custom_select')
            : null;
        if (!element) return false;
        if (Object.hasOwn(element, 'value') || 'value' in element) element.value = model;
        if (typeof element.dispatchEvent === 'function' && typeof globalThis.Event === 'function') {
            element.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
        }
        return true;
    } catch {
        return false;
    }
}

function switchToCustomSource(settings) {
    // ST 1.17.0 的原生切换入口：改变 select 值并触发 change，让 ST 自己的
    // 处理器更新 chat_completion_source / UI（插件不复制这套逻辑）。
    const jq = getJQuery();
    if (jq) {
        try {
            jq('#chat_completion_source').val('custom').trigger('change');
            return true;
        } catch {
            // 原生入口异常时才走直接赋值兜底。
        }
    }
    // 无 jQuery 的回退：直接赋值同一字段并保存（仍只在用户确认 + 服务端
    // 成功之后执行，不存在偷偷改 source 的路径）。
    settings.chat_completion_source = 'custom';
    saveSettingsDebouncedLocal();
    return true;
}

async function reassertCustomModel(model) {
    const fresh = freshChatSettings();
    if (!fresh) return;
    if (typeof fresh.custom_model === 'string' && fresh.custom_model === model) return;
    fresh.custom_model = model;
    await persistSettings();
}

// W4/W8：等待服务端/保存期间用户取消或切换预设后，旧快照不得再覆盖新设置。
// 只有“弹窗世代未变、预设世代未变且当前 custom_url 仍是本次写入的网关 base”
// 才算本次确认仍然有效。
function applyContextUnchanged(applySeq, applyPresetSeq) {
    const latest = freshChatSettings();
    return !!latest
        && applySeq === modelRequestSeq
        && applyPresetSeq === presetChangeSeq
        && typeof latest.custom_url === 'string'
        && latest.custom_url === L.GATEWAY_CUSTOM_BASE_URL;
}

// W8：取消/失败且没有更新的预设或更晚的接入接管当前设置时，可以安全恢复
// 本次确认前的 Custom URL/model（同时同步原生展示控件），避免“用户自有
// 第三方 key 留在 api_key_custom，而 URL 已指向网关”的外送窗口。
function canRestoreApplySnapshot(applyPresetSeq) {
    const latest = freshChatSettings();
    if (!latest
        || typeof latest.custom_url !== 'string'
        || latest.custom_url !== L.GATEWAY_CUSTOM_BASE_URL) {
        return false;
    }
    if (applyPresetSeq === presetChangeSeq) return true;
    // 预设切换过：只有预设自己没改 custom_url 时，网关 URL 仍是本次流程
    // 写入的值，可以恢复；预设显式设置 URL 时由预设拥有，不覆盖。
    return presetOwnsCustomUrl === false;
}

// W5：ST 1.17.0 的原生 Custom 面板不会因直接改 oai_settings 而刷新（源切换
// 只触发 select change，不复制 URL/model 到输入框）。服务端确认成功后把两个
// 展示控件同步为实际生效值；settings 已由插件保存，这里不再触发 input 事件
// 以免重复保存/覆盖。
function syncNativeCustomDisplay(model, url) {
    if (typeof model !== 'string') model = '';
    const targetUrl = typeof url === 'string' ? url : L.GATEWAY_CUSTOM_BASE_URL;
    const jq = getJQuery();
    if (jq) {
        try {
            jq('#custom_api_url_text').val(targetUrl);
            jq('#custom_model_id').val(model);
            return true;
        } catch {
            // 原生入口异常时尝试 DOM 兜底。
        }
    }
    try {
        const doc = globalThis.document;
        if (!doc || typeof doc.getElementById !== 'function') return false;
        const urlInput = doc.getElementById('custom_api_url_text');
        const modelInput = doc.getElementById('custom_model_id');
        if (!urlInput || !modelInput) return false;
        urlInput.value = targetUrl;
        modelInput.value = model;
        return true;
    } catch {
        return false;
    }
}

function rejectUnavailableModelSelection(applySeq, status) {
    const stillCurrent = applySeq === modelRequestSeq;
    if (stillCurrent) {
        modelDialogConfirm.disabled = false;
        modelDialogConfirm.textContent = '确认选择';
    }
    if (status === 'pending') {
        agToast('warning', '模型目录正在刷新，请等待刷新完成后再确认。');
    } else {
        if (status === 'error') {
            agToast('warning', '模型目录暂不可用，请刷新模型目录后重试。');
        } else if (status === 'auth') {
            agToast('warning', '登录状态已变化，请重新连接后再选择模型。');
        } else {
            agToast('warning', '模型已不在当前目录或不可接入，请重新选择。');
        }
        if (stillCurrent && modelDialog && modelDialog.open) modelDialog.close();
    }
    renderModels();
}

// 跨标签页串行化接入流程（同源 Web Locks 可用时）：避免旧标签在 release
// 返回后恢复快照时覆盖另一标签刚完成的新接入。不可用时退回本标签队列。
function withCrossTabApplyLock(fn) {
    const locks = globalThis.navigator && globalThis.navigator.locks;
    if (locks && typeof locks.request === 'function') {
        try {
            return locks.request('apercus-gateway-apply', () => Promise.resolve().then(fn));
        } catch { /* fall through */ }
    }
    return Promise.resolve().then(fn);
}

async function applyModelSelection() {
    const name = modelDialogName;
    const switchSource = modelDialogSwitchSource === true;
    if (typeof name !== 'string' || name.length === 0) return;
    if (!modelDialogConfirm || modelDialogConfirm.disabled) return;
    // I3：记下本次确认对应的弹窗/预设世代；等待保存与服务端期间用户关闭
    // 弹窗或切换预设都会让世代 +1。
    const applySeq = modelRequestSeq;
    const applyPresetSeq = presetChangeSeq;
    modelDialogConfirm.disabled = true;
    modelDialogConfirm.textContent = '正在接入…';

    applyFlowActive += 1;
    try {
        // 先等在途的状态刷新 `/relay-sync` 落定，避免它带着无 attempt 的
        // body 抢先轮换凭据、把本次接入刚准备的 pending 作废。
        await waitForStatusRelaySync();
        // W8：同一时间只跑一个接入流程。新确认排在旧流程之后（含旧流程的
        // 取消回滚/凭据清理），再读取最新设置；避免两个流程交错写同一组
        // custom_url/custom_model 与同一个 Custom key。
        const previous = applyQueueTail;
        let releaseQueue;
        applyQueueTail = new Promise((resolve) => { releaseQueue = resolve; });
        try {
            await previous;
            await withCrossTabApplyLock(() => runApplyModel(name, switchSource, applySeq, applyPresetSeq));
        } finally {
            releaseQueue();
        }
    } finally {
        applyFlowActive = Math.max(0, applyFlowActive - 1);
    }
}

async function runApplyModel(name, switchSource, applySeq, applyPresetSeq) {
    // 排队期间用户又取消/换了预设或打开了更新的确认：本次确认已过期，
    // 不写设置、不请求服务端。
    if (applySeq !== modelRequestSeq || applyPresetSeq !== presetChangeSeq) {
        if (applySeq === modelRequestSeq) {
            modelDialogConfirm.disabled = false;
            modelDialogConfirm.textContent = '确认选择';
        }
        agToast('warning', '接入已取消或设置已变更，未请求服务端写入 Custom key。');
        renderModels();
        return;
    }
    // 确认弹窗可以跨过一次目录刷新：确认时按最新目录和 modelsPending 再复核，
    // 避免把刷新前选中、现已移除/不可接入的模型提交给不复核成员资格的 /apply-model。
    const catalogStatus = modelCatalogStatus(name);
    if (catalogStatus !== 'ok') {
        rejectUnavailableModelSelection(applySeq, catalogStatus);
        return;
    }
    const settings = freshChatSettings();
    if (!settings) {
        agToast('warning', '无法读取酒馆对话补全设置，模型选择不可用。');
        return;
    }
    const choice = modelChoiceFor(name);
    if (!choice || choice.disabled || !choice.face) {
        rejectUnavailableModelSelection(applySeq, 'unavailable');
        return;
    }
    if (choice.face !== 'chat') {
        await runApplyRelayModel(name, switchSource, applySeq, applyPresetSeq, choice.face, settings);
        return;
    }

    // G2：先写 custom_url / custom_model 并 await 真正落盘（SETTINGS_UPDATED
    // 确认）；保存失败 → 不请求服务端、不写 key，恢复内存设置并提示。
    const snapshot = snapshotModelSettings(settings);
    // ST 1.17.0 chat-completions.js 会在 custom_url 后追加 /chat/completions，
    // 所以这里写 base（含 /v1、不含后缀）。
    settings.custom_url = L.GATEWAY_CUSTOM_BASE_URL;
    settings.custom_model = name;
    const saved = await persistSettings();
    state.settingsSaveUncertain = saved.uncertain === true;
    // W4：保存期间用户可能取消/切换预设；此后不得再按旧快照回滚，也不得
    // 继续请求服务端写 key（否则会把凭据写到一个已经不属于本次确认的配置）。
    if (!applyContextUnchanged(applySeq, applyPresetSeq)) {
        // W6：若期间用户已打开更新的一次确认，共享的 confirm 按钮属于新弹窗，
        // 旧流程不得重置/关闭它（否则会把新弹窗的世代作废）。
        // W8：没有预设/更新的接入接管时，恢复本次确认前的 Custom 设置，避免
        // 用户自有的第三方 key 留在 api_key_custom 而 URL 已指向网关。
        if (canRestoreApplySnapshot(applyPresetSeq)) {
            const restorePresetSeq = presetChangeSeq;
            restoreModelSettings(settings, snapshot);
            const restored = await persistSettings();
            state.settingsSaveUncertain = restored.uncertain === true;
            if (presetChangeSeq === restorePresetSeq) {
                syncNativeCustomDisplay(
                    snapshot.customModelOwn ? snapshot.customModel : '',
                    snapshot.customUrlOwn ? snapshot.customUrl : '',
                );
                agToast('warning', restored.ok
                    ? '接入已取消：已恢复原 Custom 设置，未写入凭据。'
                    : '接入已取消：内存设置已恢复但落盘未确认，请检查 Custom URL/模型后再生成。');
            } else {
                // 落盘期间又切换了预设：展示以新预设为准，不写回旧快照控件。
                agToast('warning', '接入已取消：期间预设已变更，请检查当前 Custom 设置。');
            }
        } else {
            agToast('warning', '接入已取消或设置已变更，未请求服务端写入 Custom key。');
        }
        if (applySeq === modelRequestSeq) {
            modelDialogConfirm.disabled = false;
            modelDialogConfirm.textContent = '确认选择';
        }
        renderModels();
        return;
    }
    // I7：无法确认落盘（无 SETTINGS_UPDATED 的降级宿主/旧 debounce 路径）时
    // fail-closed：不调 /apply-model、不写凭据，恢复内存设置并提示。
    if (saved.uncertain) {
        restoreModelSettings(settings, snapshot);
        saveSettingsDebouncedLocal();
        modelDialogConfirm.disabled = false;
        modelDialogConfirm.textContent = '确认选择';
        agToast('warning', '无法确认设置已保存，未写入凭据（Custom 源 key）。请检查酒馆设置保存后再试。');
        renderModels();
        return;
    }
    if (!saved.ok) {
        restoreModelSettings(settings, snapshot);
        saveSettingsDebouncedLocal();
        modelDialogConfirm.disabled = false;
        modelDialogConfirm.textContent = '确认选择';
        agToast('error', `设置保存失败：${saved.reason || '未确认落盘'}。未请求服务端写入 Custom key；请检查酒馆设置保存后再试。`);
        renderModels();
        return;
    }
    // 保存设置期间目录也可能被刷新：在请求服务端写 key 前再复核一次并回滚设置。
    const latestCatalogStatus = modelCatalogStatus(name);
    if (latestCatalogStatus !== 'ok') {
        const restorePresetSeq = presetChangeSeq;
        restoreModelSettings(settings, snapshot);
        const restored = await persistSettings();
        state.settingsSaveUncertain = restored.uncertain === true;
        if (presetChangeSeq === restorePresetSeq) {
            syncNativeCustomDisplay(
                snapshot.customModelOwn ? snapshot.customModel : '',
                snapshot.customUrlOwn ? snapshot.customUrl : '',
            );
            if (latestCatalogStatus === 'pending') {
                agToast('warning', restored.ok
                    ? '模型目录正在刷新，已恢复原 Custom 设置，未写入凭据；请等待刷新完成后重试。'
                    : '模型目录正在刷新：内存设置已恢复但落盘未确认，请检查 Custom 设置后再试。');
            } else if (latestCatalogStatus === 'error') {
                agToast('warning', restored.ok
                    ? '模型目录暂不可用，已恢复原 Custom 设置，未写入凭据；请刷新模型目录后重试。'
                    : '模型目录暂不可用：内存设置已恢复但落盘未确认，请检查 Custom 设置后再试。');
            } else if (latestCatalogStatus === 'auth') {
                agToast('warning', restored.ok
                    ? '登录状态已变化，已恢复原 Custom 设置，未写入凭据；请重新连接后再试。'
                    : '登录状态已变化：内存设置已恢复但落盘未确认，请检查 Custom 设置后再试。');
            } else {
                agToast('warning', restored.ok
                    ? '模型已不在当前目录或不可接入，已恢复原 Custom 设置，未写入凭据。'
                    : '模型已不在当前目录或不可接入：内存设置已恢复但落盘未确认，请检查 Custom 设置后再试。');
            }
        } else {
            // 落盘期间又切换了预设：展示以新预设为准，不写回旧快照控件。
            agToast('warning', '模型目录已刷新：期间预设已变更，请检查当前 Custom 设置。');
        }
        if (applySeq === modelRequestSeq) {
            modelDialogConfirm.disabled = false;
            modelDialogConfirm.textContent = '确认选择';
            if (latestCatalogStatus !== 'pending' && modelDialog && modelDialog.open) modelDialog.close();
        }
        renderModels();
        return;
    }

    const attemptId = newRelayAttemptId();
    if (!attemptId) {
        if (applySeq === modelRequestSeq) {
            modelDialogConfirm.disabled = false;
            modelDialogConfirm.textContent = '确认选择';
        }
        agToast('error', '模型接入失败：无法生成安全接入标识，未发起接入。');
        renderModels();
        return;
    }
    const applyStart = captureSettingsSnapshotStart();
    const result = await request('/apply-model', {
        method: 'POST',
        body: JSON.stringify({ model: name, switchSource, attempt_id: attemptId }),
    });
    if (!result.ok) {
        // W10b：登录失效时先按本次 attempt 清理并清空 Custom URL，再刷新状态；
        // 随后失败路径不得回滚到旧快照（那会把可能残留的网关 key 配到第三方地址）。
        const loginInvalid = isLoginInvalidResult(result);
        let loginCleanupSkipped = false;
        let loginCustomUrlOutcome = null;
        if (loginInvalid) {
            const loginCleanup = await handleLoginInvalidCleanup(
                settings, attemptId, snapshotUrlOf(snapshot), applyStart,
            );
            loginCleanupSkipped = loginCleanup.skipped;
            loginCustomUrlOutcome = {
                cleared: loginCleanup.customUrlCleared === true,
                unconfirmed: loginCleanup.customUrlUnconfirmed === true,
            };
            if (!loginCleanupSkipped) {
                reportLoginInvalid((message) => agToast('warning', message));
            }
        }
        const error = errorFrom(result, '服务器未确认接入');
        // F10/G1：只有服务端明确拒绝（4xx / 完全未写的 custom_source_write_failed）
        // 才回滚到第三方 URL；custom_source_write_partial、网络不确定（status 0 /
        // 超时 / 其他 5xx）保留网关 URL——回滚到可能已收到 key 的第三方源比停留
        // 在网关更危险，且 key 归属未知，需要重新武装清理。
        const bindingChanged = isBindingChangedResult(result);
        const settingsChanged = isSettingsChangedResult(result);
        const rollback = L.shouldRollbackApplyModel(result.status, error.code);
        const canRestore = rollback && !loginInvalid && !bindingChanged && !settingsChanged
            && canRestoreApplySnapshot(applyPresetSeq);
        if (settingsChanged || bindingChanged) {
            // 两类错误都可能附带磁盘安全快照（settings_changed / binding_changed）：
            // 按新鲜度对齐内存，无快照时刷新 /status，避免本页旧值覆盖新绑定设置。
            if (!applyServerSettingsSnapshotIfFresh(result, settings, applyStart)) {
                void refreshStatus();
            }
            antitrunc.customKeyPresent = null;
        }
        if (!rollback) antitrunc.customKeyPresent = null;
        if (applySeq === modelRequestSeq) {
            modelDialogConfirm.disabled = false;
            modelDialogConfirm.textContent = '确认选择';
        }
        if (canRestore) {
            const restorePresetSeq = presetChangeSeq;
            const snapshotUrl = snapshotUrlOf(snapshot);
            if (L.isPluginRelayCustomUrl(snapshotUrl)) {
                const restoredRelay = await restoreRelayAfterChatApplyFailure(
                    settings, snapshot, applyPresetSeq, name,
                );
                if (presetChangeSeq === restorePresetSeq) {
                    if (restoredRelay.ok) {
                        agToast('error', `模型接入失败：${describeError(result, '服务器未确认接入')}（已清理并恢复原 relay 配置）`);
                    } else if (restoredRelay.cleanupFailed) {
                        agToast('error', `模型接入失败：${describeError(result, '服务器未确认接入')}（原 relay 配置未能恢复，且本次待激活凭据清理未确认；请重试清理或退出登录）`);
                    } else if (restoredRelay.diskChanged) {
                        agToast('error', `模型接入失败：${describeError(result, '服务器未确认接入')}（其他页面已修改 Custom 设置，未覆盖当前设置）`);
                    } else {
                        agToast('error', `模型接入失败：${describeError(result, '服务器未确认接入')}（原 relay 配置未能恢复，已清空 Custom URL；请重新选择模型）`);
                    }
                } else {
                    agToast('error', `模型接入失败：${describeError(result, '服务器未确认接入')}（期间预设已变更，请检查当前 Custom 设置）`);
                }
            } else {
                restoreModelSettings(settings, snapshot);
                const restored = await persistSettings();
                state.settingsSaveUncertain = restored.uncertain === true;
                if (presetChangeSeq === restorePresetSeq) {
                    syncNativeCustomDisplay(
                        snapshot.customModelOwn ? snapshot.customModel : '',
                        snapshot.customUrlOwn ? snapshot.customUrl : '',
                    );
                    agToast('error', restored.ok
                        ? `模型接入失败：${describeError(result, '服务器未确认接入')}（已回滚 custom_url / custom_model）`
                        : `模型接入失败：${describeError(result, '服务器未确认接入')}（内存已回滚但落盘未确认，请检查设置）`);
                } else {
                    agToast('error', `模型接入失败：${describeError(result, '服务器未确认接入')}（期间预设已变更，请检查当前 Custom 设置）`);
                }
            }
        } else if (loginInvalid && loginCleanupSkipped) {
            agToast('error', `模型接入失败：${describeError(result, '服务器未确认接入')}（登录已失效，但当前 Custom 设置已被新的接入接管，未清理当前设置）`);
        } else if (loginInvalid) {
            // 登录失效不是“等待期间设置已变更”：按实际清理结果提示，不能把
            // 用户没做过的设置变更归因给用户，也不能在保留第三方 URL 时谎称已清空。
            agToast('error', `模型接入失败：${describeError(result, '服务器未确认接入')}（登录已失效，${loginCustomUrlNote(loginCustomUrlOutcome, '已清空网关 Custom URL')}，请重新连接）`);
        } else if (bindingChanged) {
            // 重绑/退出后不能用旧 relay/chat 快照在新绑定上重新 prepare/sync。
            agToast('error', `模型接入失败：${describeError(result, '服务器未确认接入')}（登录或绑定状态已变更，未回滚当前设置；请刷新状态后重试）`);
        } else if (settingsChanged) {
            agToast('error', `模型接入失败：${describeError(result, '服务器未确认接入')}（服务器检测到 Custom 设置已变更，未回滚当前设置；请检查设置后重试）`);
        } else if (rollback) {
            // W4：等待期间用户取消/切换预设，旧快照会覆盖新配置；保留当前值。
            agToast('error', `模型接入失败：${describeError(result, '服务器未确认接入')}（等待期间设置已变更，未回滚当前设置）`);
        } else {
            agToast('error', `模型接入结果未知：${describeError(result, '服务器未确认接入')}。已保留网关 URL；请重试，或退出登录清理后再试。`);
        }
        renderModels();
        return;
    }
    // chat 面成功响应必须是 {status:"applied", model}；若服务端按最新目录把
    // 该模型改判为非 chat，会返回 prepared 并只写 pending。不能当成功放行：
    // 先按 attempt_id 清理 pending/可能写入的 key，再按需回滚设置。
    const appliedPayload = isPlainObj(result.json) ? result.json : null;
    if (!appliedPayload || appliedPayload.status !== 'applied' || appliedPayload.model !== name) {
        const prepared = !!(appliedPayload && appliedPayload.status === 'prepared');
        const reasonText = prepared
            ? '服务器按最新目录改为非 chat 接入'
            : '服务器响应不符合契约';
        const cleanupBaseline = {
            url: currentCustomUrlValue(),
            model: name,
        };
        const cleanupResult = await cleanupCustomKey(undefined, { force: true, attemptId });
        const cleanupCleared = isPlainObj(cleanupResult) && cleanupResult.cleared === true;
        const cleanupSkipped = isPlainObj(cleanupResult) && cleanupResult.skipped === true;
        const diskDrifted = releaseDiskDriftedFromAttempt(
            cleanupResult, L.GATEWAY_CUSTOM_BASE_URL, name,
        );
        if (cleanupCleared && diskDrifted) {
            applyReleaseSettingsSnapshot(cleanupResult, settings, applyStart);
            agToast('error', `模型接入失败：${reasonText}（其他页面已修改 Custom 设置，已清理本次写入的凭据，未覆盖当前设置）`);
        } else if (cleanupCleared && canRestoreApplySnapshot(applyPresetSeq)) {
            const restorePresetSeq = presetChangeSeq;
            // release 已删除旧插件凭据/归属：不能只写回 URL/model。按快照模式
            // 重新写入 chat 网关 key（/apply-model）或 relay 凭据（prepare→
            // persist→/relay-sync）；第三方快照只恢复设置（用户条目未被删）。
            const restoreOutcome = await restoreSnapshotAfterRelease(
                settings, snapshot, applyPresetSeq, cleanupBaseline,
            );
            if (restoreOutcome.cleanupFailed) {
                agToast('error', `模型接入失败：${reasonText}（已清理旧凭据，但本次待激活凭据清理未确认；请重试清理或退出登录）`);
            } else if (!restoreOutcome.restored.ok) {
                agToast('error', `模型接入失败：${reasonText}（已清理，但未能恢复原 Custom 模式，请检查设置后重新接入）`);
            } else if (restoreOutcome.keyRestored === false) {
                agToast('error', `模型接入失败：${reasonText}（已清理并回滚 custom_url / custom_model，但原凭据未恢复，请重新接入模型）`);
            } else if (presetChangeSeq !== restorePresetSeq) {
                agToast('error', `模型接入失败：${reasonText}（期间预设已变更，请检查当前 Custom 设置）`);
            } else {
                agToast('error', `模型接入失败：${reasonText}（已清理并回滚 custom_url / custom_model）`);
            }
        } else if (cleanupSkipped) {
            agToast('error', `模型接入失败：${reasonText}（当前 Custom 设置已被新的接入接管，未回滚当前设置）`);
        } else if (!cleanupCleared) {
            antitrunc.customKeyPresent = null;
            agToast('error', `模型接入结果异常：${reasonText}（凭据清理未确认，已保留网关 URL；请重试或退出登录清理）`);
        } else {
            agToast('error', `模型接入失败：${reasonText}（等待期间设置已变更，未回滚当前设置）`);
        }
        if (applySeq === modelRequestSeq) {
            modelDialogConfirm.disabled = false;
            modelDialogConfirm.textContent = '确认选择';
        }
        renderModels();
        return;
    }
    // I3：/apply-model 在途期间用户可能关闭弹窗或切到第三方预设。服务端已写
    // 了 key，若此时仍自动切源/同步模型，就会把用户的新设置覆盖掉。返回后
    // 重新读取最新设置：URL 不再等于网关 base 或弹窗世代已变 → 不切源，
    // 回收本次写入的 key（force 跳过 URL 闸/节流），并按取消提示。
    const latest = freshChatSettings();
    const latestUrl = latest ? latest.custom_url : undefined;
    const settingsChanged = applySeq !== modelRequestSeq
        || applyPresetSeq !== presetChangeSeq
        || typeof latestUrl !== 'string' || latestUrl !== L.GATEWAY_CUSTOM_BASE_URL;
    if (settingsChanged) {
        antitrunc.customKeyPresent = null;
        const latestUrlSafe = latest && typeof latestUrl === 'string';
        const stillGateway = latestUrlSafe && latestUrl === L.GATEWAY_CUSTOM_BASE_URL;
        const stillCurrent = applySeq === modelRequestSeq;
        if (stillCurrent) {
            modelDialogConfirm.disabled = false;
            modelDialogConfirm.textContent = '确认选择';
        }
        if (stillGateway) {
            // W4：当前设置仍指向网关（例如用户取消后另一个接入已完成，或
            // 切到同样指向网关的预设）。此时 force 清理会删除“本次”之外的
            // 插件自有 key（包括更新一次成功接入写入的 key），因此跳过清理；
            // 保留的 key 仍只会发往网关。
            agToast('warning', '接入已取消：等待期间设置已变更但仍指向网关，保留已写入的 Custom key；未切换对话补全源。');
        } else {
            const cleanupResult = await cleanupCustomKey(
                latest ? { custom_url: latestUrl } : null,
                { force: true, attemptId },
            );
            antitrunc.customKeyPresent = null;
            // J4：只有服务端确认 cleared:true 才能说“已清理”；read_failed/残留/
            // 请求失败一律如实提示凭据可能残留，不得谎称回收成功。
            const cleanupSkipped = isPlainObj(cleanupResult) && cleanupResult.skipped === true;
            const cleared = isPlainObj(cleanupResult) && cleanupResult.cleared === true;
            if (cleanupSkipped) {
                agToast('warning', '接入已取消：当前 Custom 设置已被新的接入接管，保留当前凭据，未清理。');
            } else {
                agToast('warning', cleared
                    ? '接入已取消：等待期间设置已变更，已清理本次写入的 Custom key，未切换对话补全源。'
                    : '接入已取消：等待期间设置已变更，凭据可能残留，请重试清理或退出登录。');
            }
        }
        // await cleanup 期间可能有新的确认（B）开始：用最新序号判断，别把
        // B 的弹窗当成 A 的关掉。
        if (applySeq === modelRequestSeq && modelDialog && modelDialog.open) modelDialog.close();
        renderModels();
        renderAntitrunc();
        return;
    }
    antitrunc.customKeyPresent = true;
    // I2：key 已被（重新）写入，旧的同 URL 清理节流窗口作废。
    resetCustomCleanupThrottle();
    // G6：切源前同步原生模型控件，切源后再同步并复核 custom_model 未被 ST
    // 的源切换重填逻辑覆盖。
    syncNativeCustomModelSelect(name);
    if (switchSource === true) switchToCustomSource(settings);
    syncNativeCustomModelSelect(name);
    await reassertCustomModel(name);
    // 原生展示必须先于序号判断同步：取消/关闭弹窗也会让序号变，但没有新确认
    // 接手；此时 A 的 key/URL 已落库，原生框若停在旧第三方地址，用户提交会把
    // 网关 key 配到第三方端点。提示与关弹窗仍交给最新确认。
    syncNativeCustomDisplay(name);
    if (applySeq !== modelRequestSeq) return;
    agToast('success', switchSource
        ? `已接入模型：${name}（对话补全源已切换为 Custom）。`
        : `已接入模型：${name}。`);
    if (modelDialog && modelDialog.open) modelDialog.close();
    renderModels();
    renderAntitrunc();
}

function runMemoryReloadPass(options) {
    if (!memoryFeature || typeof memoryFeature.reconcileReload !== 'function') {
        return Promise.resolve(null);
    }
    if (memoryReloadInflight) return memoryReloadInflight;
    const notifyStale = Boolean(options && options.notifyStale);
    const feature = memoryFeature;
    const pass = Promise.resolve()
        .then(() => feature.reconcileReload())
        .then((result) => {
            refreshMemory();
            if (notifyStale && result && result.ok && Array.isArray(result.staleEntryIds)
                && result.staleEntryIds.length > 0) {
                agToast('warning', `加载核对：${result.staleEntryIds.length} 条摘要来源发生位移，已标为待重摘，需确认后再重摘。`);
            }
            return result;
        })
        .catch(() => null)
        .finally(() => {
            if (memoryReloadInflight === pass) memoryReloadInflight = null;
        });
    memoryReloadInflight = pass;
    return pass;
}

// ===== 三协议发送：非 chat 面（prepare → persist → /relay-sync） =====

function resetApplyConfirmIfCurrent(applySeq) {
    if (applySeq !== modelRequestSeq) return;
    if (!modelDialogConfirm) return;
    modelDialogConfirm.disabled = false;
    modelDialogConfirm.textContent = '确认选择';
}

function currentCustomUrlValue() {
    const settings = freshChatSettings();
    return settings && typeof settings.custom_url === 'string'
        ? settings.custom_url
        : undefined;
}

function currentCustomModelValue() {
    const settings = freshChatSettings();
    return settings && typeof settings.custom_model === 'string'
        ? settings.custom_model
        : undefined;
}

// attempt_id → 生成该接入时本标签页已确认的 auth_generation。服务端重启后内存
// attempt 映射丢失，清理时携带它供服务端核对当前持久化绑定，避免换号后旧标签页
// 的延迟清理误删新绑定的凭据。只存非敏感代际，不写浏览器持久化存储。
const relayAttemptGenerations = new Map();

function newRelayAttemptId() {
    let id = null;
    try {
        const c = globalThis.crypto;
        if (c && typeof c.randomUUID === 'function') {
            const generated = c.randomUUID();
            if (typeof generated === 'string' && generated.length > 0) {
                id = generated.replace(/-/g, '');
            }
        }
        if (id === null && c && typeof c.getRandomValues === 'function') {
            const bytes = new Uint8Array(16);
            c.getRandomValues(bytes);
            let out = '';
            for (const b of bytes) out += b.toString(16).padStart(2, '0');
            id = out;
        }
    } catch { id = null; }
    if (id === null) return null;
    relayAttemptGenerations.set(id, typeof state.summaryGeneration === 'string'
        ? state.summaryGeneration
        : '');
    if (relayAttemptGenerations.size > 64) {
        const oldest = relayAttemptGenerations.keys().next().value;
        relayAttemptGenerations.delete(oldest);
    }
    return id;
}

// 等待期间其他标签页/接入把 Custom URL 切到新的插件目标（chat 网关或另一个
// relay 面）时，本流程的 force release 会删掉新操作刚写入的凭据，必须跳过。
function isNewerPluginCustomTarget(currentUrl, expectedUrl) {
    if (currentUrl === L.GATEWAY_CUSTOM_BASE_URL) {
        return expectedUrl !== L.GATEWAY_CUSTOM_BASE_URL;
    }
    return L.isPluginRelayCustomUrl(currentUrl) && currentUrl !== expectedUrl;
}

async function releaseCustomKeyUnlessTakenOver(expectedUrl, attemptId) {
    if (isNewerPluginCustomTarget(currentCustomUrlValue(), expectedUrl)) {
        return { cleared: false, skipped: true };
    }
    return cleanupCustomKey(undefined, { force: true, attemptId });
}

// 快照恢复后当前 URL 可能等于快照自身（网关/另一个 relay 面），不能按
// “与本次目标不同即接管”判断；只有既非本次目标也非刚恢复快照的插件目标才算接管。
async function releaseCustomKeyForAttempt(targetUrl, snapshotUrl, attemptId) {
    const current = currentCustomUrlValue();
    const isPluginTarget = current === L.GATEWAY_CUSTOM_BASE_URL
        || L.isPluginRelayCustomUrl(current);
    if (isPluginTarget && current !== targetUrl && current !== snapshotUrl) {
        return { cleared: false, skipped: true };
    }
    return cleanupCustomKey(undefined, { force: true, attemptId });
}

function relayApplyContextUnchanged(applySeq, applyPresetSeq, targetUrl, targetModel) {
    const latest = freshChatSettings();
    return !!latest
        && applySeq === modelRequestSeq
        && applyPresetSeq === presetChangeSeq
        && typeof latest.custom_url === 'string'
        && latest.custom_url === targetUrl
        && typeof latest.custom_model === 'string'
        && latest.custom_model === targetModel;
}

function canRestoreRelayApplySnapshot(applyPresetSeq, targetUrl, targetModel) {
    const latest = freshChatSettings();
    if (!latest
        || typeof latest.custom_url !== 'string'
        || latest.custom_url !== targetUrl) {
        return false;
    }
    if (typeof targetModel === 'string'
        && (typeof latest.custom_model !== 'string' || latest.custom_model !== targetModel)) {
        return false;
    }
    if (applyPresetSeq === presetChangeSeq) return true;
    return presetOwnsCustomUrl === false;
}

// 恢复期间预设发生变更时，只有预设不拥有 custom_url 才仍可同步原生 Custom
// 展示控件；预设显式接管 URL 时不得覆盖其展示值。
function restoreDisplaySynced(restorePresetSeq) {
    return presetChangeSeq === restorePresetSeq || presetOwnsCustomUrl === false;
}

// cleanupAndRestoreSnapshot 返回的恢复结果（外层 restoreSnapshotAfterRelease
// 形状）：必须落盘成功、模式恢复且凭据（网关 key/relay 凭据）恢复才算完全恢复。
function restoreOutcomeComplete(outcome) {
    return !!(outcome
        && outcome.restored
        && outcome.restored.ok === true
        && outcome.modeRestored !== false
        && outcome.keyRestored !== false);
}

// release 成功后若没有按快照恢复（预设接管 URL 等），本地内存中的 relay URL
// 已无对应凭据，必须对齐为服务端清空后的状态，避免后续保存复活失效中继地址。
// 若用户在等待期间把 custom_model 改成别的值，保留用户模型，不写回旧快照。
function alignMemoryAfterReleaseWithoutRestore(settings, snapshot, targetUrl, attemptedModel) {
    if (!settings || settings.custom_url !== targetUrl) return;
    const currentModel = currentCustomModelValue();
    const preserveModel = typeof attemptedModel === 'string'
        && currentModel !== attemptedModel;
    settings.custom_url = '';
    if (!preserveModel && snapshot && snapshot.customModelOwn) {
        settings.custom_model = snapshot.customModel;
    }
    syncNativeCustomDisplay(
        preserveModel ? (typeof currentModel === 'string' ? currentModel : '') : snapshotModelOf(snapshot),
        '',
    );
}

function restoreApplySnapshotDisplay(snapshot) {
    syncNativeCustomDisplay(
        snapshot.customModelOwn ? snapshot.customModel : '',
        snapshot.customUrlOwn ? snapshot.customUrl : '',
    );
}

function snapshotUrlOf(snapshot) {
    return snapshot && snapshot.customUrlOwn && typeof snapshot.customUrl === 'string'
        ? snapshot.customUrl
        : '';
}

function snapshotModelOf(snapshot) {
    return snapshot && snapshot.customModelOwn && typeof snapshot.customModel === 'string'
        ? snapshot.customModel
        : '';
}

function isUncertainRelayWrite(result) {
    if (!result || result.ok) return false;
    if (result.status === 0) return true;
    const err = result.json && result.json.error;
    return !!(err && err.code === 'custom_source_write_partial');
}

// /relay-sync 检测到持久化 settings 已漂移（如另一标签页改了 custom_url/model）时
// 会在错误体带 settings_changed:true；本标签页内存设置已过时，不能再用旧快照
// 回滚并落盘覆盖磁盘上更新的配置。
function isSettingsChangedResult(result) {
    return !!(result && result.ok === false && isPlainObj(result.json)
        && isPlainObj(result.json.error)
        && result.json.error.settings_changed === true);
}

// 409 not_connected 等绑定变化错误（logout/重绑/epoch 变化）：不能用旧快照回滚。
function isBindingChangedResult(result) {
    return !!(result && result.ok === false && isPlainObj(result.json)
        && isPlainObj(result.json.error)
        && result.json.error.binding_changed === true);
}

function captureSettingsSnapshotStart() {
    return { url: currentCustomUrlValue(), model: currentCustomModelValue() };
}

function settingsSnapshotStillMatches(start) {
    return !!start
        && currentCustomUrlValue() === start.url
        && currentCustomModelValue() === start.model;
}

function hasServerSettingsSnapshot(result) {
    return !!(isPlainObj(result) && isPlainObj(result.json)
        && isPlainObj(result.json.error)
        && typeof result.json.error.current_custom_url === 'string'
        && typeof result.json.error.current_custom_model === 'string');
}

// 逐字段校验新鲜度：用户自请求发起以来改过的字段若与快照不同，保留用户新值
// 不覆盖；未改过的字段可安全对齐到磁盘快照。发生丢弃时刷新状态。
function applySettingsSnapshotFields(snapshotUrl, snapshotModel, settings, starts) {
    const currentUrl = currentCustomUrlValue();
    const currentModel = currentCustomModelValue();
    let urlFresh = true;
    let modelFresh = true;
    for (const start of starts) {
        if (!start) continue;
        if (currentUrl !== start.url && snapshotUrl !== currentUrl) urlFresh = false;
        if (currentModel !== start.model && snapshotModel !== currentModel) modelFresh = false;
    }
    if (!urlFresh && !modelFresh) {
        void refreshStatus();
        return false;
    }
    if (urlFresh) settings.custom_url = snapshotUrl;
    if (modelFresh) settings.custom_model = snapshotModel;
    syncNativeCustomDisplay(
        typeof settings.custom_model === 'string' ? settings.custom_model : '',
        typeof settings.custom_url === 'string' ? settings.custom_url : '',
    );
    if (!urlFresh || !modelFresh) void refreshStatus();
    return true;
}

function applyServerSettingsSnapshotIfFresh(result, settings, start) {
    if (!hasServerSettingsSnapshot(result)) return false;
    if (!settings) return false;
    const err = result.json.error;
    return applySettingsSnapshotFields(
        err.current_custom_url, err.current_custom_model, settings, [start],
    );
}

// release 响应附带磁盘当前 custom_url/model（仅 settings 可读且服务器清理了
// URL 判定时出现）：用于跨标签场景把本页内存对齐到磁盘，避免旧快照覆盖新值。
function applyReleaseSettingsSnapshot(cleanupResult, settings, startOverride) {
    if (!settings || !isPlainObj(cleanupResult)) return false;
    if (typeof cleanupResult.currentCustomUrl !== 'string'
        || typeof cleanupResult.currentCustomModel !== 'string') {
        return false;
    }
    const starts = Array.isArray(startOverride) ? startOverride.slice() : [startOverride];
    starts.push(cleanupResult.settingsStart);
    return applySettingsSnapshotFields(
        cleanupResult.currentCustomUrl,
        cleanupResult.currentCustomModel,
        settings,
        starts,
    );
}

// release 成功但服务器确认磁盘 URL 并非 relay 目标（url_cleared:false）：
// 说明另一标签页/用户已把设置改成第三方或网关 base，绝不能用本页旧快照覆盖。
function releaseUrlWasNotCleared(cleanupResult) {
    return isPlainObj(cleanupResult) && cleanupResult.urlCleared === false;
}

// release 报告磁盘 URL 未清（不是 relay 目标）时，判断磁盘是否真的偏离了
// 本页旧快照：返回的快照仍等于旧快照说明只是旧快照本身不是 relay 目标（例如
// chat 网关 base），属于正常结果，可以继续按快照恢复；没有快照或与旧快照不同
// 才视为其他标签页/用户已改动，跳过恢复避免覆盖。
function releaseDiskDriftedFromSnapshot(cleanupResult, snapshot) {
    if (!isPlainObj(cleanupResult)) return false;
    const hasSnapshot = typeof cleanupResult.currentCustomUrl === 'string'
        && typeof cleanupResult.currentCustomModel === 'string';
    if (cleanupResult.urlCleared === true) {
        // 服务器刚清完 URL 又读到非空 URL 或模型已变化：说明清理后其他标签页
        // 已写入新值，不能用旧快照覆盖。空 URL 且模型未变是正常清理结果；缺少
        // 安全快照（settings 不可读或 URL 含凭据风险被省略）按未知漂移 fail-closed。
        return !hasSnapshot || cleanupResult.currentCustomUrl !== ''
            || cleanupResult.currentCustomModel !== snapshotModelOf(snapshot);
    }
    if (cleanupResult.urlCleared !== false) return false;
    if (!hasSnapshot) return true;
    return cleanupResult.currentCustomUrl !== snapshotUrlOf(snapshot)
        || cleanupResult.currentCustomModel !== snapshotModelOf(snapshot);
}

// 本次接入已把磁盘写成 expectedUrl/expectedModel：release 返回的磁盘快照若
// 偏离（或清理后 URL 非空），说明另一页面/用户在接入期间改走了设置。与旧
// 快照比较会把本次自己写入的 URL/model 误判成漂移，这里以本次写入值为准。
function releaseDiskDriftedFromAttempt(cleanupResult, expectedUrl, expectedModel) {
    if (!isPlainObj(cleanupResult)) return false;
    const hasSnapshot = typeof cleanupResult.currentCustomUrl === 'string'
        && typeof cleanupResult.currentCustomModel === 'string';
    if (!hasSnapshot) {
        // 服务器报告了 url_cleared（true/false）却没有可安全展示的磁盘快照：
        // 无法证明磁盘未被其他页面改走，按未知漂移处理，禁止后续按旧快照
        // 恢复/清空。无 url_cleared 字段的旧/简化响应保持原行为。
        return typeof cleanupResult.urlCleared === 'boolean';
    }
    const expectedCurrentUrl = cleanupResult.urlCleared === true ? '' : expectedUrl;
    return cleanupResult.currentCustomUrl !== expectedCurrentUrl
        || cleanupResult.currentCustomModel !== expectedModel;
}

function loginCustomUrlNote(outcome, clearedText) {
    if (outcome && outcome.cleared === true) return clearedText;
    if (outcome && outcome.unconfirmed === true) return 'Custom URL 清理未确认落盘，请检查设置';
    return '已保留当前 Custom 设置';
}

// 登录失效清理：release 明确报告磁盘 URL 不是 relay 目标时，按服务器快照对齐
// 内存；只有磁盘当前 URL 仍明确属于插件目标（网关数据面或固定 relay URL）才
// 强清，第三方/空 URL 或快照缺失（URL 含凭据被服务端省略）一律不覆盖。
// 返回 {cleared, unconfirmed}：cleared=true 表示确实清空并落盘确认；
// unconfirmed=true 表示尝试强清但落盘未确认；两者都 false 表示保留当前设置。
async function clearCustomUrlAfterLoginCleanup(cleanupResult, settings, startOverride) {
    const outcome = (cleared, unconfirmed) => ({
        cleared: cleared === true,
        unconfirmed: unconfirmed === true,
    });
    if (isPlainObj(cleanupResult)
        && typeof cleanupResult.currentCustomUrl === 'string'
        && typeof cleanupResult.currentCustomModel === 'string') {
        // 无论 url_cleared 是 true 还是 false，只要服务器返回了可安全展示的
        // 磁盘快照就对齐内存；只有当前 URL 仍明确属于插件目标且等待期间设置
        // 未被改成更新配置（另一标签页/用户重连、换面或改模型）时才强清。
        applyReleaseSettingsSnapshot(cleanupResult, settings, startOverride);
        const currentUrl = currentCustomUrlValue();
        const pluginOwned = typeof currentUrl === 'string'
            && (isGatewayDataHostUrl(currentUrl) || L.isPluginRelayCustomUrl(currentUrl));
        if (!pluginOwned) return outcome(false, false);
        const baselines = [
            startOverride,
            isPlainObj(cleanupResult) ? cleanupResult.settingsStart : null,
        ].filter((start) => start && typeof start === 'object');
        if (baselines.length === 0
            || baselines.some((start) => !settingsSnapshotStillMatches(start))) {
            return outcome(false, false);
        }
        const cleared = await clearCustomUrlAfterLoginClear(true);
        return outcome(cleared, !cleared);
    }
    if (isPlainObj(cleanupResult) && cleanupResult.cleared === true
        && typeof cleanupResult.urlCleared === 'boolean') {
        // 清理成功但服务器没有返回可安全展示的磁盘快照（URL 含 userinfo/
        // query/fragment 被省略，或 settings 不可读）：磁盘当前值无法确认，
        // 保留当前内存设置并刷新状态，不能强清落盘覆盖其他页面刚写入的配置。
        void refreshStatus();
        return outcome(false, false);
    }
    const starts = [
        startOverride,
        isPlainObj(cleanupResult) ? cleanupResult.settingsStart : null,
    ];
    if (starts.some((start) => start && !settingsSnapshotStillMatches(start))) {
        // 清理失败/无快照且用户在等待期间改了设置：保留当前配置，不能强清。
        void refreshStatus();
        return outcome(false, false);
    }
    const currentUrl = currentCustomUrlValue();
    const currentModel = currentCustomModelValue();
    const pluginOwned = typeof currentUrl === 'string'
        && (isGatewayDataHostUrl(currentUrl) || L.isPluginRelayCustomUrl(currentUrl));
    if (!pluginOwned) return outcome(false, false);
    const alreadyEmpty = typeof currentUrl === 'string' && currentUrl.length === 0
        && typeof currentModel === 'string' && currentModel.length === 0;
    if (alreadyEmpty) return outcome(false, false);
    const cleared = await clearCustomUrlAfterLoginClear(true);
    return outcome(cleared, !cleared);
}

// 登录失效清理必须按本次 attempt 栅栏：另一标签页换绑/新接入后，旧标签页的
// 延迟清理不能撤销新映射或删除新凭据/设置。
async function handleLoginInvalidCleanup(settings, attemptId, expectedUrl, startOverride) {
    if (isNewerPluginCustomTarget(currentCustomUrlValue(), expectedUrl)) {
        return { skipped: true, takenOver: true };
    }
    const cleanupResult = await cleanupCustomKey(undefined, { force: true, attemptId });
    if (isPlainObj(cleanupResult) && cleanupResult.skipped === true) {
        return { skipped: true, takenOver: true, cleanupResult };
    }
    const customUrlOutcome = await clearCustomUrlAfterLoginCleanup(
        cleanupResult, settings, startOverride,
    );
    return {
        skipped: false,
        takenOver: false,
        cleanupResult,
        customUrlCleared: customUrlOutcome.cleared,
        customUrlUnconfirmed: customUrlOutcome.unconfirmed,
    };
}

// release 确认后按旧快照恢复网关 key（chat 模式）或 relay 凭据（relay 模式）。
// release 会删除插件自有 Custom 条目，因此 chat 回滚必须重新经 chat /apply-model
// 写入当前网关 key，不能只恢复 custom_url。
async function restoreChatKeyAfterRelease(snapshot, context) {
    const model = snapshotModelOf(snapshot);
    if (!model) return { ok: false, reason: 'no_model' };
    const attemptId = newRelayAttemptId();
    if (!attemptId) return { ok: false, reason: 'attempt_unavailable' };
    const settings = context && context.settings ? context.settings : null;
    const result = await request('/apply-model', {
        method: 'POST',
        body: JSON.stringify({ model, switchSource: false, attempt_id: attemptId }),
    });
    const payload = result.ok && isPlainObj(result.json) ? result.json : null;
    if (payload && payload.status === 'prepared') {
        // 旧 chat 模型已不再声明 chat 面：服务端按 relay prepare 写了 pending。
        // 立即用本次 attempt_id 清理，避免 pending 阻塞后续接入。
        const cleanup = await cleanupCustomKey(undefined, { force: true, attemptId });
        return {
            ok: false,
            reason: 'model_face_changed',
            cleared: isPlainObj(cleanup) && cleanup.cleared === true,
        };
    }
    if (!payload || payload.status !== 'applied' || payload.model !== model) {
        return { ok: false, reason: result.ok ? 'invalid_response' : 'apply_failed' };
    }
    // 服务端写 key 的 pre-write 校验与响应返回之间，其他标签页可能把
    // custom_url 改到第三方；落盘后再复核一次当前 URL 与操作世代，漂移时
    // 立即按本次 attempt_id 回收刚写入的网关 key，避免它被发往第三方。
    const fresh = freshChatSettings();
    const activeUrl = fresh && typeof fresh.custom_url === 'string'
        ? fresh.custom_url
        : undefined;
    const drifted = activeUrl !== L.GATEWAY_CUSTOM_BASE_URL;
    if (drifted) {
        const cleanup = await cleanupCustomKey(undefined, { force: true, attemptId });
        if (settings) applyReleaseSettingsSnapshot(cleanup, settings);
        return {
            ok: false,
            reason: 'context_changed',
            cleared: isPlainObj(cleanup) && cleanup.cleared === true,
        };
    }
    antitrunc.customKeyPresent = true;
    resetCustomCleanupThrottle();
    return { ok: true };
}

async function restoreRelayModeAfterRelease(settings, snapshot, applyPresetSeq, baseline) {
    const snapshotUrl = snapshotUrlOf(snapshot);
    const snapshotModel = snapshotModelOf(snapshot);
    const face = L.faceForRelayBaseUrl(snapshotUrl);
    if (!face || !snapshotModel) return { ok: false, reason: 'invalid_snapshot' };
    const attemptId = newRelayAttemptId();
    if (!attemptId) return { ok: false, reason: 'attempt_unavailable' };
    const restorePresetSeq = presetChangeSeq;
    const priorUrl = settings && typeof settings.custom_url === 'string'
        ? settings.custom_url
        : '';
    const priorModel = settings && typeof settings.custom_model === 'string'
        ? settings.custom_model
        : '';
    // 基线必须在上一笔 release/接入请求之前采样（由调用方传入）：若 release
    // 在途期间用户改了 custom_model，事后读取的 priorModel 会把新值当成原值，
    // 让 prepare 的快照核对误判为未漂移并覆盖用户设置。
    const baselineUrl = baseline && typeof baseline.url === 'string'
        ? baseline.url
        : priorUrl;
    const baselineModel = baseline && typeof baseline.model === 'string'
        ? baseline.model
        : priorModel;
    // 预期磁盘状态：release 成功路径 URL 已被清空（或本来就是空）；chat 失败
    // 路径磁盘 URL 仍是本次写入的网关 base。prepare 期间服务端观测到的
    // settings_snapshot 必须与预期一致，否则以服务端快照为准，不用旧快照覆盖。
    const expectedDiskUrl = (baselineUrl === '' || L.isPluginRelayCustomUrl(baselineUrl))
        ? ''
        : baselineUrl;
    const expectedDiskModel = baselineModel;
    const baselineStart = { url: expectedDiskUrl, model: expectedDiskModel };
    const releaseAttempt = () => {
        const current = currentCustomUrlValue();
        if (isNewerPluginCustomTarget(current, snapshotUrl) && current !== expectedDiskUrl) {
            return Promise.resolve({ cleared: false, skipped: true });
        }
        return cleanupCustomKey(undefined, { force: true, attemptId });
    };
    // 对齐内存到预期磁盘 URL（release 已清空，或 chat 失败路径保持网关 base）。
    settings.custom_url = expectedDiskUrl;
    const prepareStart = captureSettingsSnapshotStart();
    const prep = await request('/apply-model', {
        method: 'POST',
        body: JSON.stringify({ model: snapshotModel, switchSource: false, attempt_id: attemptId }),
    });
    if (!prep.ok && isSettingsChangedResult(prep)) {
        // 服务端在 prepare 前/写 pending 后检测到另一页面改了 settings：此时
        // 它已取消刚写入的 pending（或根本未写）并 tombstone 本次 attempt；
        // 不能再走通用失败分支的 releaseAttempt（会返回 superseded）然后让
        // 调用方按旧内存 URL 清空/落盘覆盖第三方配置。先按新鲜度对齐服务端
        // 安全快照，再按磁盘漂移返回；无安全快照则保留内存并刷新 /status。
        let applied = false;
        const err = prep.json && isPlainObj(prep.json.error) ? prep.json.error : null;
        if (hasServerSettingsSnapshot(prep)) {
            applied = applySettingsSnapshotFields(
                err.current_custom_url, err.current_custom_model, settings,
                [baselineStart, prepareStart],
            );
        }
        if (!applied) void refreshStatus();
        let cleanupFailed = false;
        if (err && err.active_cleanup_failed === true) {
            // 服务端确认仍有 active relay 凭据未能清理（URL 已指向第三方/不可读）：
            // 必须重试全量清理，不能把残留插件凭据留在第三方地址下。
            const cleanup = await cleanupCustomKey(undefined, { force: true });
            cleanupFailed = !(isPlainObj(cleanup) && cleanup.cleared === true);
            antitrunc.customKeyPresent = null;
        } else if (err && err.code === 'custom_source_write_partial') {
            // 仅本次 prepare 的 pending 清理失败：只重试 pending_only，保留 active。
            const cleanup = await cleanupCustomKey(undefined, {
                force: true, pendingOnly: true, attemptId,
            });
            const cleared = isPlainObj(cleanup) && cleanup.cleared === true;
            const skipped = isPlainObj(cleanup) && cleanup.skipped === true;
            cleanupFailed = !cleared && !skipped;
        }
        return {
            ok: false,
            reason: 'settings_changed',
            cleared: false,
            cleanupSkipped: false,
            cleanupFailed,
            diskChanged: true,
        };
    }
    if (!prep.ok && isBindingChangedResult(prep)) {
        // 绑定/登录已变化：服务端不会接受旧接入的恢复，也禁止用旧快照回滚。
        // 只按新鲜度对齐服务端安全快照（或刷新 /status），并标记磁盘已变化，
        // 防止调用方把旧 relay URL 清空后落盘覆盖新绑定设置。
        let applied = false;
        const err = prep.json && isPlainObj(prep.json.error) ? prep.json.error : null;
        if (hasServerSettingsSnapshot(prep)) {
            applied = applySettingsSnapshotFields(
                err.current_custom_url, err.current_custom_model, settings,
                [baselineStart, prepareStart],
            );
        }
        if (!applied) void refreshStatus();
        return {
            ok: false,
            reason: 'binding_changed',
            cleared: false,
            cleanupSkipped: false,
            cleanupFailed: false,
            diskChanged: true,
        };
    }
    const prepared = prep.ok
        ? L.validateRelayPrepareResult(prep.json, snapshotModel, state.status, attemptId)
        : { ok: false };
    const afterPrepareUrl = currentCustomUrlValue();
    const afterPrepareModel = currentCustomModelValue();
    const snapshotMismatch = !!(prepared.ok
        && (prepared.settingsSnapshot.customUrl !== expectedDiskUrl
            || prepared.settingsSnapshot.customModel !== expectedDiskModel));
    const contextChanged = afterPrepareUrl !== expectedDiskUrl
        || afterPrepareModel !== expectedDiskModel;
    if (!prepared.ok || prepared.baseUrl !== snapshotUrl || snapshotMismatch || contextChanged) {
        let cleanup;
        if (snapshotMismatch) {
            // prepare 观测到磁盘已被改走：先只取消本次 prepare 的 pending，
            // 避免误删正在使用的 active 凭据；失败再按 attempt 栅栏做完整清理。
            cleanup = await cleanupCustomKey(undefined, {
                force: true, pendingOnly: true, attemptId,
            });
            const pendingSkipped = isPlainObj(cleanup) && cleanup.skipped === true;
            const pendingCleared = isPlainObj(cleanup) && cleanup.cleared === true;
            // 只有服务端明确报告 pending 已有 new_fingerprint 时才退回完整清理；
            // 存储/读取失败等不确定结果不得扩大成会删除 active 凭据的清理。
            if (!pendingSkipped && !pendingCleared
                && isPlainObj(cleanup) && cleanup.reason === 'pending_has_credential') {
                cleanup = await releaseAttempt();
            }
        } else {
            cleanup = await releaseAttempt();
        }
        const cleanupSkipped = isPlainObj(cleanup) && cleanup.skipped === true;
        const cleanupCleared = isPlainObj(cleanup) && cleanup.cleared === true;
        const cleanupFailed = snapshotMismatch && !cleanupSkipped && !cleanupCleared;
        let diskChanged = false;
        if (snapshotMismatch) {
            // release 响应没有新鲜可用的磁盘快照（或用户在清理期间又改了设置）：
            // 保留当前内存值并刷新 /status，绝不能用 prepare 阶段读到的旧快照覆盖。
            if (!applyReleaseSettingsSnapshot(cleanup, settings, [baselineStart, prepareStart])) {
                void refreshStatus();
            }
            diskChanged = true;
        } else if (cleanupSkipped) {
            // 清理被更新接入取代（绑定已变化/新目标接管）：禁止清空或回滚落盘。
            void refreshStatus();
            diskChanged = true;
        } else {
            diskChanged = releaseDiskDriftedFromSnapshot(cleanup, snapshot);
            if (diskChanged) {
                if (!applyReleaseSettingsSnapshot(cleanup, settings, [baselineStart, prepareStart])) {
                    void refreshStatus();
                }
            }
        }
        let reason;
        if (snapshotMismatch) reason = cleanupFailed ? 'cleanup_failed' : 'settings_changed';
        else if (cleanupSkipped) reason = 'binding_changed';
        else if (!prepared.ok || prepared.baseUrl !== snapshotUrl) reason = 'prepare_failed';
        else if (applyPresetSeq !== presetChangeSeq) reason = 'preset_changed';
        else reason = 'context_changed';
        return {
            ok: false,
            reason,
            cleared: cleanupCleared,
            cleanupSkipped,
            cleanupFailed,
            diskChanged,
        };
    }
    settings.custom_url = snapshotUrl;
    settings.custom_model = snapshotModel;
    const saved = await persistSettings();
    state.settingsSaveUncertain = saved.uncertain === true;
    const afterPersistUrl = currentCustomUrlValue();
    const afterPersistModel = currentCustomModelValue();
    if (saved.uncertain || !saved.ok
        || !canRestoreRelayApplySnapshot(applyPresetSeq, snapshotUrl, snapshotModel)
        || afterPersistUrl !== snapshotUrl || afterPersistModel !== snapshotModel) {
        const cleanup = await releaseAttempt();
        const cleanupSkipped = isPlainObj(cleanup) && cleanup.skipped === true;
        if (cleanupSkipped) {
            void refreshStatus();
            return {
                ok: false,
                reason: 'binding_changed',
                saved,
                cleared: false,
                cleanupSkipped: true,
                diskChanged: true,
            };
        }
        const diskChanged = releaseDiskDriftedFromAttempt(cleanup, snapshotUrl, snapshotModel);
        if (diskChanged) {
            if (!applyReleaseSettingsSnapshot(cleanup, settings, [baselineStart, prepareStart])) void refreshStatus();
        } else if (afterPersistUrl === snapshotUrl) settings.custom_url = '';
        return {
            ok: false,
            reason: 'persist_failed',
            saved,
            cleared: isPlainObj(cleanup) && cleanup.cleared === true,
            diskChanged,
        };
    }
    const syncStart = captureSettingsSnapshotStart();
    const sync = await request('/relay-sync', {
        method: 'POST',
        body: JSON.stringify({ attempt_id: attemptId }),
    });
    const synced = sync.ok
        ? L.validateRelaySyncResult(sync.json, prepared.face)
        : { ok: false };
    const afterSyncUrl = currentCustomUrlValue();
    const afterSyncModel = currentCustomModelValue();
    if (!synced.ok
        || !canRestoreRelayApplySnapshot(applyPresetSeq, snapshotUrl, snapshotModel)
        || afterSyncUrl !== snapshotUrl || afterSyncModel !== snapshotModel) {
        const syncSettingsChanged = !sync.ok && isSettingsChangedResult(sync);
        const syncBindingChanged = !sync.ok && isBindingChangedResult(sync);
        const cleanup = await releaseAttempt();
        const cleanupSkipped = isPlainObj(cleanup) && cleanup.skipped === true;
        const diskChanged = releaseDiskDriftedFromAttempt(cleanup, snapshotUrl, snapshotModel);
        if (syncSettingsChanged || syncBindingChanged || cleanupSkipped) {
            // 绑定/设置已变化或清理被更新接入取代：不得再用旧快照清空/回滚并
            // 落盘覆盖磁盘设置；优先对齐 release 快照，其次同步错误安全快照，
            // 都没有则刷新 /status。标记 diskChanged 让调用方跳过后续清空落盘。
            if (!applyReleaseSettingsSnapshot(cleanup, settings, syncStart)) {
                if (!applyServerSettingsSnapshotIfFresh(sync, settings, syncStart)) {
                    void refreshStatus();
                }
            }
            return {
                ok: false,
                reason: (syncBindingChanged || cleanupSkipped)
                    ? 'binding_changed'
                    : 'settings_changed',
                saved,
                cleared: isPlainObj(cleanup) && cleanup.cleared === true,
                cleanupSkipped,
                diskChanged: true,
            };
        }
        if (diskChanged) {
            if (!applyReleaseSettingsSnapshot(cleanup, settings, syncStart)) void refreshStatus();
        } else if (afterSyncUrl === snapshotUrl) settings.custom_url = '';
        return {
            ok: false,
            reason: synced.ok ? 'context_changed' : 'sync_failed',
            saved,
            cleared: isPlainObj(cleanup) && cleanup.cleared === true,
            diskChanged,
        };
    }
    antitrunc.customKeyPresent = true;
    resetCustomCleanupThrottle();
    const displaySynced = restoreDisplaySynced(restorePresetSeq);
    if (displaySynced) syncNativeCustomDisplay(snapshotModel, snapshotUrl);
    return { ok: true, saved, displaySynced, face: prepared.face };
}

// chat 面接入失败但旧快照是 relay 配置：服务端在切换前已按归属清理旧 relay
// 凭据/归属，不能只把 relay URL 写回设置（那会留下无凭据的 broken source）。
// 按旧快照重新走 prepare → persist → /relay-sync 恢复 relay 模式；恢复失败时
// 清空并落盘 Custom URL，避免停留在无凭据的网关/中继地址上。
async function restoreRelayAfterChatApplyFailure(settings, snapshot, applyPresetSeq, attemptedModel) {
    const restorePresetSeq = presetChangeSeq;
    const baseline = {
        url: currentCustomUrlValue(),
        model: typeof attemptedModel === 'string' ? attemptedModel : currentCustomModelValue(),
    };
    const outcome = await restoreRelayModeAfterRelease(
        settings, snapshot, applyPresetSeq, baseline,
    );
    if (outcome.ok) return outcome;
    if (outcome.cleanupFailed) {
        return {
            ok: false,
            reason: outcome.reason,
            saved: null,
            cleanupFailed: true,
            diskChanged: outcome.diskChanged === true,
        };
    }
    if (outcome.cleanupSkipped) {
        return {
            ok: false,
            reason: outcome.reason,
            saved: null,
            cleanupSkipped: true,
            diskChanged: outcome.diskChanged === true,
        };
    }
    if (outcome.diskChanged) {
        return { ok: false, reason: outcome.reason, saved: null, diskChanged: true };
    }
    const currentUrl = currentCustomUrlValue();
    const ownsCurrentUrl = currentUrl === snapshotUrlOf(snapshot) || currentUrl === '';
    if (!ownsCurrentUrl) {
        return { ok: false, reason: outcome.reason, saved: null };
    }
    settings.custom_url = '';
    const saved = await persistSettings();
    state.settingsSaveUncertain = saved.uncertain === true;
    if (restoreDisplaySynced(restorePresetSeq)) {
        syncNativeCustomDisplay(snapshotModelOf(snapshot), '');
    }
    return { ok: false, reason: outcome.reason, saved };
}

async function restoreSnapshotAfterRelease(settings, snapshot, applyPresetSeq, baseline) {
    const snapshotUrl = snapshotUrlOf(snapshot);
    if (L.isPluginRelayCustomUrl(snapshotUrl)) {
        const relayBaseline = baseline || {
            url: snapshotUrlOf(snapshot),
            model: snapshotModelOf(snapshot),
        };
        const relayOutcome = await restoreRelayModeAfterRelease(
            settings, snapshot, applyPresetSeq, relayBaseline,
        );
        return {
            restored: relayOutcome.ok ? { ok: true } : { ok: false },
            displaySynced: relayOutcome.ok ? relayOutcome.displaySynced !== false : false,
            keyRestored: relayOutcome.ok,
            modeRestored: relayOutcome.ok,
            reason: relayOutcome.reason || null,
            diskChanged: relayOutcome.diskChanged === true,
            cleanupFailed: relayOutcome.cleanupFailed === true,
        };
    }
    const restorePresetSeq = presetChangeSeq;
    restoreModelSettings(settings, snapshot);
    const restored = await persistSettings();
    state.settingsSaveUncertain = restored.uncertain === true;
    const displaySynced = restoreDisplaySynced(restorePresetSeq);
    if (displaySynced) restoreApplySnapshotDisplay(snapshot);
    let keyRestored = true;
    if (snapshotUrl === L.GATEWAY_CUSTOM_BASE_URL) {
        if (restored.ok && !restored.uncertain) {
            const key = await restoreChatKeyAfterRelease(snapshot, { settings });
            keyRestored = key.ok;
        } else {
            keyRestored = false;
        }
    }
    return { restored, displaySynced, keyRestored, modeRestored: true, reason: null };
}

// prepare 结果不确定/响应非法/取消时：先 release 清理 pending 与插件条目，
// 若当前设置仍等于旧快照则按旧模式恢复（含 chat 网关 key 或 relay 凭据）。
async function cleanupAndRestoreSnapshot(settings, snapshot, applyPresetSeq, attemptId) {
    const expectedUrl = snapshotUrlOf(snapshot);
    if (isNewerPluginCustomTarget(currentCustomUrlValue(), expectedUrl)) {
        return { cleared: false, restored: null, takenOver: true };
    }
    const cleanup = await releaseCustomKeyUnlessTakenOver(expectedUrl, attemptId);
    const skipped = isPlainObj(cleanup) && cleanup.skipped === true;
    if (skipped) return { cleared: false, restored: null, takenOver: true };
    const cleared = isPlainObj(cleanup) && cleanup.cleared === true;
    if (!cleared) return { cleared: false, restored: null };
    if (releaseDiskDriftedFromSnapshot(cleanup, snapshot)) {
        applyReleaseSettingsSnapshot(cleanup, settings);
        return { cleared: true, restored: null, diskChanged: true };
    }
    const latest = freshChatSettings();
    const currentUrl = latest && typeof latest.custom_url === 'string' ? latest.custom_url : '';
    const canRestore = currentUrl === expectedUrl
        && (applyPresetSeq === presetChangeSeq || presetOwnsCustomUrl === false);
    if (!canRestore) {
        // 未按旧快照恢复（预设接管同 URL / 当前 URL 已变）：release 已清掉
        // 服务器上的 relay URL/凭据，本页内存必须对齐磁盘快照，避免后续保存
        // 把无凭据的 relay 地址写回；快照不可用或已过时则刷新状态。
        if (!applyReleaseSettingsSnapshot(cleanup, settings)) void refreshStatus();
        return { cleared: true, restored: null, diskChanged: true };
    }
    const restored = await restoreSnapshotAfterRelease(settings, snapshot, applyPresetSeq);
    if (restored && restored.cleanupFailed) {
        return {
            cleared: false,
            restored: null,
            cleanupFailed: true,
            diskChanged: restored.diskChanged === true,
        };
    }
    if (restored && restored.diskChanged) {
        return { cleared: true, restored: null, diskChanged: true };
    }
    return { cleared: true, restored };
}

// 非 chat 面失败/取消时先恢复本次快照，再无条件调用 /release-custom-key：
// 服务端只清精确匹配的插件 relay URL 与插件自有条目，用户自有配置保留。
// 恢复落盘失败时仍执行 release，避免中继凭据留在可能仍指向中继的配置上。
async function restoreRelaySettingsAndRelease(settings, snapshot, applyPresetSeq, targetUrl, attemptId, attemptedModel) {
    // 等待落盘期间用户可能已把 custom_url 改到第三方目标（或预设接管了 URL）：
    // 此时只能撤销映射并清理插件条目，不能用旧快照覆盖当前设置。
    if (!canRestoreRelayApplySnapshot(applyPresetSeq, targetUrl)) {
        const cleanup = await releaseCustomKeyUnlessTakenOver(targetUrl, attemptId);
        const cleared = isPlainObj(cleanup) && cleanup.cleared === true;
        if (cleared && !applyReleaseSettingsSnapshot(cleanup, settings)) void refreshStatus();
        return {
            restored: { ok: false },
            displaySynced: false,
            cleared,
            modeRestored: false,
            skippedRestore: true,
            cleanupSkipped: isPlainObj(cleanup) && cleanup.skipped === true,
        };
    }
    const baseline = {
        url: targetUrl,
        model: typeof attemptedModel === 'string' ? attemptedModel : currentCustomModelValue(),
    };
    // 先按 attempt_id 释放本次接入：若同目标已有更新接入（superseded），
    // 必须在改动 settings 之前停手，不能用旧快照覆盖较新接入的配置。
    const cleanup = await releaseCustomKeyUnlessTakenOver(targetUrl, attemptId);
    const cleanupSkipped = isPlainObj(cleanup) && cleanup.skipped === true;
    const cleared = isPlainObj(cleanup) && cleanup.cleared === true;
    if (cleanupSkipped) {
        return {
            restored: { ok: false },
            displaySynced: false,
            cleared: false,
            modeRestored: false,
            skippedRestore: true,
            cleanupSkipped: true,
        };
    }
    if (!cleared) {
        return {
            restored: { ok: false },
            displaySynced: false,
            cleared: false,
            modeRestored: false,
            skippedRestore: true,
            cleanupSkipped: false,
        };
    }
    const diskDrifted = typeof attemptedModel === 'string'
        ? releaseDiskDriftedFromAttempt(cleanup, targetUrl, attemptedModel)
        : releaseDiskDriftedFromSnapshot(cleanup, snapshot);
    const userChangedModel = typeof attemptedModel === 'string'
        && currentCustomModelValue() !== attemptedModel;
    if (diskDrifted) {
        const preserveModel = userChangedModel ? currentCustomModelValue() : null;
        applyReleaseSettingsSnapshot(cleanup, settings);
        if (preserveModel !== null) {
            settings.custom_model = preserveModel;
            syncNativeCustomDisplay(preserveModel, settings.custom_url);
        }
        return {
            restored: { ok: false },
            displaySynced: false,
            cleared: true,
            modeRestored: false,
            skippedRestore: true,
            cleanupSkipped: false,
            diskChanged: true,
        };
    }
    if (userChangedModel) {
        // 用户在落盘期间改了模型：不能把旧快照整体恢复覆盖新模型；只对齐
        // 服务器确认后的 URL（通常已清空），保留用户模型并刷新状态。
        const preserveModel = currentCustomModelValue();
        if (applyReleaseSettingsSnapshot(cleanup, settings)) {
            settings.custom_model = preserveModel;
            syncNativeCustomDisplay(preserveModel, settings.custom_url);
        } else {
            alignMemoryAfterReleaseWithoutRestore(settings, snapshot, targetUrl, attemptedModel);
            void refreshStatus();
        }
        return {
            restored: { ok: false },
            displaySynced: false,
            cleared: true,
            modeRestored: false,
            skippedRestore: true,
            cleanupSkipped: false,
        };
    }
    const snapshotUrl = snapshotUrlOf(snapshot);
    if (L.isPluginRelayCustomUrl(snapshotUrl)) {
        const relayRestore = await restoreRelayModeAfterRelease(
            settings, snapshot, applyPresetSeq, baseline,
        );
        return {
            restored: { ok: relayRestore.ok, saved: relayRestore.saved || null },
            displaySynced: relayRestore.ok ? relayRestore.displaySynced !== false : false,
            cleared: relayRestore.cleanupFailed === true ? false : true,
            modeRestored: relayRestore.ok,
            diskChanged: relayRestore.diskChanged === true,
            cleanupFailed: relayRestore.cleanupFailed === true,
        };
    }
    const restorePresetSeq = presetChangeSeq;
    restoreModelSettings(settings, snapshot);
    const restored = await persistSettings();
    state.settingsSaveUncertain = restored.uncertain === true;
    const displaySynced = restoreDisplaySynced(restorePresetSeq);
    if (displaySynced) restoreApplySnapshotDisplay(snapshot);
    let modeRestored = true;
    if (snapshotUrl === L.GATEWAY_CUSTOM_BASE_URL) {
        if (restored.ok && !restored.uncertain) {
            const key = await restoreChatKeyAfterRelease(snapshot, { settings });
            modeRestored = key.ok;
        } else {
            modeRestored = false;
        }
    }
    return { restored, displaySynced, cleared: true, modeRestored };
}

async function runApplyRelayModel(name, switchSource, applySeq, applyPresetSeq, face, settings) {
    const snapshot = snapshotModelSettings(settings);
    const attemptId = newRelayAttemptId();
    if (!attemptId) {
        resetApplyConfirmIfCurrent(applySeq);
        agToast('error', '模型接入失败：无法生成安全接入标识，未发起接入。');
        renderModels();
        return;
    }
    const prepareStart = captureSettingsSnapshotStart();
    const prepareResult = await request('/apply-model', {
        method: 'POST',
        body: JSON.stringify({ model: name, switchSource, attempt_id: attemptId }),
    });
    if (!prepareResult.ok) {
        const loginInvalid = isLoginInvalidResult(prepareResult);
        if (loginInvalid) {
            const loginCleanup = await handleLoginInvalidCleanup(
                settings, attemptId, snapshotUrlOf(snapshot), prepareStart,
            );
            resetApplyConfirmIfCurrent(applySeq);
            if (loginCleanup.skipped) {
                agToast('error', `模型接入失败：${describeError(prepareResult, '服务器未确认接入')}（登录已失效，但当前 Custom 设置已被新的接入接管，未清理当前设置）`);
            } else {
                reportLoginInvalid((message) => agToast('warning', message));
                const loginNote = loginCustomUrlNote({
                    cleared: loginCleanup.customUrlCleared === true,
                    unconfirmed: loginCleanup.customUrlUnconfirmed === true,
                }, '已清空 Custom URL');
                agToast('error', `模型接入失败：${describeError(prepareResult, '服务器未确认接入')}（登录已失效，${loginNote}，请重新连接）`);
            }
            renderModels();
            return;
        }
        if (isSettingsChangedResult(prepareResult)) {
            applyServerSettingsSnapshotIfFresh(prepareResult, settings, prepareStart);
            const err = prepareResult.json && isPlainObj(prepareResult.json.error)
                ? prepareResult.json.error
                : null;
            let cleanupNote = '';
            if (err && err.active_cleanup_failed === true) {
                // 服务端无法确认 active relay 凭据已从第三方 URL 下移除：重试全量清理。
                const cleanup = await cleanupCustomKey(undefined, { force: true });
                const cleared = isPlainObj(cleanup) && cleanup.cleared === true;
                antitrunc.customKeyPresent = null;
                cleanupNote = cleared
                    ? '（服务器插件残留凭据清理失败，已重试清理）'
                    : '（服务器插件残留凭据清理未确认，请重试清理或退出登录）';
            } else if (err && err.code === 'custom_source_write_partial') {
                // 只有本次 prepare 的 pending 清理失败；只重试 pending_only，不能
                // 升级为会删除 active relay 凭据的全量清理。
                const cleanup = await cleanupCustomKey(undefined, {
                    force: true, pendingOnly: true, attemptId,
                });
                const cleared = isPlainObj(cleanup) && cleanup.cleared === true;
                const skipped = isPlainObj(cleanup) && cleanup.skipped === true;
                if (!cleared && !skipped) cleanupNote = '（本次待激活凭据清理未确认，请重试）';
            }
            resetApplyConfirmIfCurrent(applySeq);
            agToast('warning', `模型接入失败：${describeError(prepareResult, '服务器未确认接入')}（服务器检测到 Custom 设置已变更，未写入 pending，未覆盖当前设置${cleanupNote}）`);
            renderModels();
            return;
        }
        if (isBindingChangedResult(prepareResult)) {
            if (!applyServerSettingsSnapshotIfFresh(prepareResult, settings, prepareStart)) {
                void refreshStatus();
            }
            antitrunc.customKeyPresent = null;
            resetApplyConfirmIfCurrent(applySeq);
            agToast('error', `模型接入失败：${describeError(prepareResult, '服务器未确认接入')}（登录或绑定状态已变更，未回滚当前设置；请刷新状态后重试）`);
            renderModels();
            return;
        }
        if (isUncertainRelayWrite(prepareResult)) {
            const outcome = await cleanupAndRestoreSnapshot(settings, snapshot, applyPresetSeq, attemptId);
            resetApplyConfirmIfCurrent(applySeq);
            if (outcome.takenOver) {
                antitrunc.customKeyPresent = null;
                agToast('warning', `模型接入结果未知：${describeError(prepareResult, '服务器未确认接入')}（当前 Custom 设置已被新的接入接管，保留当前凭据，未清理）。`);
            } else if (!outcome.cleared) {
                antitrunc.customKeyPresent = null;
                agToast('error', `模型接入结果未知：${describeError(prepareResult, '服务器未确认接入')}，且清理未确认；请重试或退出登录清理后再试。`);
            } else if (outcome.restored) {
                agToast('warning', restoreOutcomeComplete(outcome.restored)
                    ? `模型接入结果未知：${describeError(prepareResult, '服务器未确认接入')}（已清理并恢复原 Custom 设置）。`
                    : `模型接入结果未知：${describeError(prepareResult, '服务器未确认接入')}（已清理，但原 Custom 设置或凭据未能完全恢复，请重新接入模型）。`);
            } else {
                agToast('warning', `模型接入结果未知：${describeError(prepareResult, '服务器未确认接入')}（已清理插件凭据，未修改当前设置）。`);
            }
            renderModels();
            renderAntitrunc();
            return;
        }
        resetApplyConfirmIfCurrent(applySeq);
        agToast('error', `模型接入失败：${describeError(prepareResult, '服务器未确认接入')}（未修改 Custom 设置）`);
        renderModels();
        return;
    }
    const prepared = L.validateRelayPrepareResult(prepareResult.json, name, state.status, attemptId);
    if (!prepared.ok) {
        // 200 但响应非法：服务端可能已写入 pending；清理并按旧快照恢复。
        const outcome = await cleanupAndRestoreSnapshot(settings, snapshot, applyPresetSeq, attemptId);
        resetApplyConfirmIfCurrent(applySeq);
        if (outcome.takenOver) {
            antitrunc.customKeyPresent = null;
            agToast('error', `模型接入失败：服务器 prepare 响应不符合契约（${prepared.reason}）（当前 Custom 设置已被新的接入接管，保留当前凭据，未清理）。`);
        } else if (!outcome.cleared) {
            antitrunc.customKeyPresent = null;
            agToast('error', `模型接入失败：服务器 prepare 响应不符合契约（${prepared.reason}），且清理未确认；请重试或退出登录清理。`);
        } else if (outcome.restored) {
            agToast('error', restoreOutcomeComplete(outcome.restored)
                ? `模型接入失败：服务器 prepare 响应不符合契约（${prepared.reason}），已清理并恢复原 Custom 设置。`
                : `模型接入失败：服务器 prepare 响应不符合契约（${prepared.reason}），已清理但原 Custom 设置或凭据未能完全恢复，请检查设置后重新接入。`);
        } else {
            agToast('error', `模型接入失败：服务器 prepare 响应不符合契约（${prepared.reason}），已清理插件凭据，未修改当前设置。`);
        }
        renderModels();
        renderAntitrunc();
        return;
    }
    if (applySeq !== modelRequestSeq || applyPresetSeq !== presetChangeSeq) {
        const outcome = await cleanupAndRestoreSnapshot(settings, snapshot, applyPresetSeq, attemptId);
        resetApplyConfirmIfCurrent(applySeq);
        if (outcome.takenOver) {
            antitrunc.customKeyPresent = null;
            agToast('warning', '接入已取消或设置已变更：当前 Custom 设置已被新的接入接管，保留当前凭据，未清理。');
        } else if (!outcome.cleared) {
            antitrunc.customKeyPresent = null;
            agToast('warning', '接入已取消或设置已变更，且清理未确认；请重试清理或退出登录。');
        } else if (outcome.diskChanged) {
            agToast('warning', '接入已取消或设置已变更：其他页面已修改 Custom 设置，已清理本次 pending，未覆盖当前设置。');
        } else if (outcome.restored) {
            agToast('warning', restoreOutcomeComplete(outcome.restored)
                ? '接入已取消或设置已变更：已清理本次 pending 并恢复原 Custom 设置。'
                : '接入已取消或设置已变更：已清理本次 pending，但原 Custom 设置或凭据未能完全恢复，请检查设置。');
        } else {
            agToast('warning', '接入已取消或设置已变更：已清理本次 pending，未修改当前设置。');
        }
        renderModels();
        renderAntitrunc();
        return;
    }

    // 服务端 prepare 时观测到的磁盘设置必须与本页发起前的快照一致；同时本页
    // 当前设置也必须仍等于请求发起时的值。若另一标签页或本页在 prepare 响应
    // 返回前改了 Custom URL/model，不能用旧快照覆盖更新的当前配置。
    const serverSnapshot = prepared.settingsSnapshot;
    const localSettingsChanged = !settingsSnapshotStillMatches(prepareStart);
    const serverSnapshotChanged = !!(serverSnapshot
        && (serverSnapshot.customUrl !== snapshotUrlOf(snapshot)
            || serverSnapshot.customModel !== snapshotModelOf(snapshot)));
    if (localSettingsChanged || serverSnapshotChanged) {
        // 先只取消本次 prepare 写入的 pending：若原配置是活跃 relay，不能把
        // 正在使用的 active 凭据/映射一起删掉。只有服务端明确报告 pending
        // 已带 new_fingerprint 时才退回完整清理；无 pending 视同无需清理，
        // 存储/读取失败等不确定结果不得扩大成删除 active 凭据的清理。
        let cleanup = await cleanupCustomKey(undefined, {
            force: true, pendingOnly: true, attemptId,
        });
        let cleanupSkipped = isPlainObj(cleanup) && cleanup.skipped === true;
        let cleared = isPlainObj(cleanup) && cleanup.cleared === true;
        if (!cleanupSkipped && !cleared
            && isPlainObj(cleanup) && cleanup.reason === 'pending_has_credential') {
            cleanup = await cleanupCustomKey(undefined, { force: true, attemptId });
            cleanupSkipped = isPlainObj(cleanup) && cleanup.skipped === true;
            cleared = isPlainObj(cleanup) && cleanup.cleared === true;
        }
        if (!cleanupSkipped) {
            // release 响应没有新鲜可用的磁盘快照时保留当前内存并刷新 /status，
            // 不写回 prepare 阶段观测到的旧 settings_snapshot。
            if (!applyReleaseSettingsSnapshot(cleanup, settings, prepareStart)) {
                void refreshStatus();
            }
        } else {
            antitrunc.customKeyPresent = null;
        }
        resetApplyConfirmIfCurrent(applySeq);
        const changeSource = localSettingsChanged
            ? '本页 Custom 设置已在等待期间被修改'
            : '服务器检测到 Custom 设置已被其他页面修改';
        if (cleanupSkipped) {
            const pendingGone = isPlainObj(cleanup) && cleanup.reason === 'not_pending';
            agToast('warning', pendingGone
                ? '模型接入失败：本次 pending 已不存在，保留当前设置，未覆盖。'
                : '模型接入失败：当前 Custom 设置已被新的接入接管，保留当前凭据，未覆盖设置。');
        } else if (cleared) {
            agToast('warning', `模型接入失败：${changeSource}，已清理本次 pending 并保留当前设置。`);
        } else {
            antitrunc.customKeyPresent = null;
            agToast('error', `模型接入失败：${changeSource}，且本次 pending 清理未确认；请重试清理或退出登录。`);
        }
        renderModels();
        return;
    }

    // prepare 已确认；此时才把固定 relay base 与模型写入 ST 设置并等待落盘。
    settings.custom_url = prepared.baseUrl;
    settings.custom_model = name;
    const saved = await persistSettings();
    state.settingsSaveUncertain = saved.uncertain === true;
    if (!relayApplyContextUnchanged(applySeq, applyPresetSeq, prepared.baseUrl, name)) {
        const outcome = await restoreRelaySettingsAndRelease(
            settings, snapshot, applyPresetSeq, prepared.baseUrl, attemptId, name,
        );
        resetApplyConfirmIfCurrent(applySeq);
        if (outcome.cleanupSkipped) {
            agToast('warning', '接入已取消：当前 Custom 设置已被新的接入接管，保留当前凭据，未清理。');
        } else if (!outcome.cleared) {
            agToast('warning', '接入已取消：清理未确认，请重试清理或退出登录；当前设置可能仍指向中继。');
        } else if (outcome.diskChanged) {
            agToast('warning', '接入已取消：其他页面已修改 Custom 设置，已清理插件凭据，未覆盖当前设置。');
        } else if (outcome.displaySynced) {
            const restoredOk = !!(outcome.restored && outcome.restored.ok === true);
            const modeRestored = outcome.modeRestored !== false;
            agToast('warning', restoredOk && modeRestored
                ? '接入已取消：已恢复原 Custom 设置，未写入 relay credential。'
                : (restoredOk
                    ? '接入已取消：已恢复原 Custom 设置，但原网关 key 未恢复，请重新接入模型。'
                    : '接入已取消：内存设置已恢复但落盘未确认，请检查 Custom URL/模型后再生成。'));
        } else if (applyPresetSeq !== presetChangeSeq) {
            agToast('warning', '接入已取消：期间预设已变更，已撤销 relay 映射并清理插件条目；请检查当前 Custom 设置。');
        } else {
            agToast('warning', '接入已取消：已撤销 relay 映射并清理插件条目，但原 Custom 设置未能恢复；请检查当前 Custom 设置。');
        }
        renderModels();
        return;
    }
    if (saved.uncertain || !saved.ok) {
        const outcome = await restoreRelaySettingsAndRelease(
            settings, snapshot, applyPresetSeq, prepared.baseUrl, attemptId, name,
        );
        resetApplyConfirmIfCurrent(applySeq);
        const savedDetail = saved.uncertain
            ? `无法确认设置已保存：${describeError({ error: { code: saved.reason || 'save_unconfirmed', message: '设置保存未确认' } }, '设置保存失败')}`
            : `设置保存失败：${saved.reason || '未确认落盘'}`;
        if (outcome.cleanupSkipped) {
            agToast('warning', `${savedDetail}（当前 Custom 设置已被新的接入接管，保留当前凭据，未清理）。`);
        } else if (!outcome.cleared) {
            agToast('warning', `${savedDetail}。未写入 relay credential，但清理未确认；请重试清理或退出登录。`);
        } else if (outcome.diskChanged) {
            agToast('warning', `${savedDetail}。其他页面已修改 Custom 设置，已清理插件凭据，未覆盖当前设置。`);
        } else {
            agToast('warning', `${savedDetail}。未写入 relay credential；请检查酒馆设置保存后再试。`);
        }
        renderModels();
        return;
    }

    // 保存期间目录/设置可能已变：在 /relay-sync 前复核模型仍可见、仍选同一面，
    // 且本页 Custom URL/model 未被其他标签页或用户改走。
    const latestCatalogStatus = modelCatalogStatus(name);
    const latestChoice = modelChoiceFor(name);
    const contextUnchanged = relayApplyContextUnchanged(
        applySeq, applyPresetSeq, prepared.baseUrl, name,
    );
    if (!contextUnchanged || latestCatalogStatus !== 'ok'
        || !latestChoice || latestChoice.face !== prepared.face) {
        const outcome = await restoreRelaySettingsAndRelease(
            settings, snapshot, applyPresetSeq, prepared.baseUrl, attemptId, name,
        );
        resetApplyConfirmIfCurrent(applySeq);
        if (outcome.cleanupSkipped) {
            agToast('warning', '模型目录或设置已变化：当前 Custom 设置已被新的接入接管，保留当前凭据，未清理。');
        } else if (!outcome.cleared) {
            agToast('warning', '模型目录或设置已变化：清理未确认，请重试清理或退出登录；当前设置可能仍指向中继。');
        } else if (outcome.diskChanged) {
            agToast('warning', '模型目录或设置已变化：其他页面已修改 Custom 设置，已清理插件凭据，未覆盖当前设置。');
        } else if (outcome.displaySynced) {
            const restoredOk = !!(outcome.restored && outcome.restored.ok === true);
            const modeRestored = outcome.modeRestored !== false;
            agToast('warning', restoredOk && modeRestored
                ? '模型目录或设置已变化，已恢复原 Custom 设置，未写入 relay credential；请刷新后重试。'
                : (restoredOk
                    ? '模型目录或设置已变化，已恢复原 Custom 设置，但原网关 key 未恢复；请重新接入模型。'
                    : '模型目录或设置已变化：内存设置已恢复但落盘未确认，请检查 Custom 设置后再试。'));
        } else if (applyPresetSeq !== presetChangeSeq) {
            agToast('warning', '模型目录或设置已变化：期间预设已变更，已撤销 relay 映射并清理插件条目；请检查当前 Custom 设置。');
        } else {
            agToast('warning', '模型目录或设置已变化：已撤销 relay 映射并清理插件条目，但原 Custom 设置未能恢复；请检查当前 Custom 设置。');
        }
        renderModels();
        return;
    }

    const syncStart = captureSettingsSnapshotStart();
    const syncResult = await request('/relay-sync', {
        method: 'POST',
        body: JSON.stringify({ attempt_id: attemptId }),
    });
    const synced = syncResult.ok
        ? L.validateRelaySyncResult(syncResult.json, prepared.face)
        : { ok: false, reason: null };
    if (!syncResult.ok || !synced.ok) {
        const loginInvalid = syncResult.ok ? false : isLoginInvalidResult(syncResult);
        if (loginInvalid) {
            if (isNewerPluginCustomTarget(currentCustomUrlValue(), prepared.baseUrl)) {
                resetApplyConfirmIfCurrent(applySeq);
                agToast('error', `模型接入失败：${describeError(syncResult, '服务器未确认接入')}（登录已失效，但当前 Custom 设置已被新的接入接管，未清理当前设置）`);
                renderModels();
                return;
            }
            const loginCleanupResult = await cleanupCustomKey(undefined, { force: true, attemptId });
            if (isPlainObj(loginCleanupResult) && loginCleanupResult.skipped === true) {
                resetApplyConfirmIfCurrent(applySeq);
                agToast('error', `模型接入失败：${describeError(syncResult, '服务器未确认接入')}（登录已失效，但当前 Custom 设置已被新的接入接管，未清理当前设置）`);
                renderModels();
                return;
            }
            const loginOutcome = await clearCustomUrlAfterLoginCleanup(
                loginCleanupResult, settings, syncStart,
            );
            reportLoginInvalid((message) => agToast('warning', message));
            resetApplyConfirmIfCurrent(applySeq);
            const loginNote = loginCustomUrlNote(loginOutcome, '已清空中继 Custom URL');
            agToast('error', `模型接入失败：${describeError(syncResult, '服务器未确认接入')}（登录已失效，${loginNote}，请重新连接）`);
            renderModels();
            return;
        }
        const urlTakenOver = isNewerPluginCustomTarget(currentCustomUrlValue(), prepared.baseUrl);
        const settingsDrifted = isSettingsChangedResult(syncResult);
        const bindingChanged = isBindingChangedResult(syncResult);
        const skipRestore = settingsDrifted || bindingChanged;
        const cleanupBaseline = { url: prepared.baseUrl, model: name };
        const cleanupResult = urlTakenOver
            ? null
            : await cleanupCustomKey(undefined, { force: true, attemptId });
        const cleanupSkipped = isPlainObj(cleanupResult) && cleanupResult.skipped === true;
        const takenOver = urlTakenOver || cleanupSkipped;
        const cleared = isPlainObj(cleanupResult) && cleanupResult.cleared === true;
        const diskDrifted = cleared && releaseDiskDriftedFromAttempt(
            cleanupResult, prepared.baseUrl, name,
        );
        // 服务端在 settings_changed/binding_changed 时附带磁盘当前 URL/model；
        // 只要本地没有更新的接管目标就对齐内存（即使 release 返回 superseded
        // 跳过清理），避免后续保存用旧值覆盖磁盘。
        if (skipRestore && !urlTakenOver) {
            // release 后快照比 sync 错误快照更新（例如 sync 报 settings_changed
            // 时 URL 仍是 relay，随后 release 清掉了 URL）；优先采用 release 快照。
            if (!applyReleaseSettingsSnapshot(cleanupResult, settings, syncStart)) {
                applyServerSettingsSnapshotIfFresh(syncResult, settings, syncStart);
            }
        } else if (diskDrifted && !urlTakenOver) {
            if (!applyReleaseSettingsSnapshot(cleanupResult, settings, syncStart)) void refreshStatus();
        }
        let restoreOutcome = null;
        if (cleared && !skipRestore && !diskDrifted
            && canRestoreRelayApplySnapshot(applyPresetSeq, prepared.baseUrl, name)) {
            restoreOutcome = await restoreSnapshotAfterRelease(
                settings, snapshot, applyPresetSeq, cleanupBaseline,
            );
        } else if (cleared && !skipRestore && !diskDrifted) {
            alignMemoryAfterReleaseWithoutRestore(settings, snapshot, prepared.baseUrl, name);
        }
        resetApplyConfirmIfCurrent(applySeq);
        const detail = syncResult.ok
            ? `服务器响应不符合契约（${synced.reason}）`
            : describeError(syncResult, '服务器未确认接入');
        if (restoreOutcome) {
            if (restoreOutcome.cleanupFailed) {
                agToast('error', `模型接入失败：${detail}（已清理旧凭据，但本次待激活凭据清理未确认；请重试清理或退出登录）`);
            } else if (!restoreOutcome.restored.ok) {
                agToast('error', `模型接入失败：${detail}（未能恢复原 Custom 模式，请检查设置后重新接入）`);
            } else if (restoreOutcome.keyRestored === false) {
                agToast('error', `模型接入失败：${detail}（已清理并回滚 custom_url / custom_model，但原网关 key 未恢复，请重新接入模型）`);
            } else {
                agToast('error', `模型接入失败：${detail}（已清理并回滚 custom_url / custom_model）`);
            }
        } else if (takenOver) {
            antitrunc.customKeyPresent = null;
            agToast('error', `模型接入失败：${detail}（当前 Custom 设置已被新的接入接管，保留当前凭据，未清理）`);
        } else if (cleared && settingsDrifted) {
            // 磁盘上的 settings 已由其他标签页/进程改成别的值；不能用本页旧快照
            // 覆盖，也不能凭旧内存状态改写 Custom URL/model。
            agToast('error', `模型接入失败：${detail}（服务器 settings 已变更，已清理插件凭据，未回滚当前设置；请检查设置后重新接入）`);
        } else if (cleared && bindingChanged) {
            agToast('error', `模型接入失败：${detail}（登录或绑定状态已变更，已清理插件凭据，未回滚当前设置；请重新连接后重试）`);
        } else if (cleared && diskDrifted) {
            agToast('error', `模型接入失败：${detail}（其他页面已修改 Custom 设置，已清理本次写入的凭据，未覆盖当前设置）`);
        } else if (cleared) {
            agToast('error', `模型接入失败：${detail}（期间设置已变更，已清理插件凭据，未回滚当前设置）`);
        } else {
            antitrunc.customKeyPresent = null;
            agToast('error', `模型接入结果未知：${detail}。已保留中继 URL；请重试，或退出登录清理后再试。`);
        }
        renderModels();
        renderAntitrunc();
        return;
    }

    // /relay-sync 在途期间用户取消、切换预设或 Custom URL/model 被改走：
    // 凭据可能已激活，必须回收。
    const latest = freshChatSettings();
    const latestUrl = latest ? latest.custom_url : undefined;
    const latestModel = latest ? latest.custom_model : undefined;
    const settingsChanged = applySeq !== modelRequestSeq
        || applyPresetSeq !== presetChangeSeq
        || typeof latestUrl !== 'string'
        || latestUrl !== prepared.baseUrl
        || typeof latestModel !== 'string'
        || latestModel !== name;
    if (settingsChanged) {
        antitrunc.customKeyPresent = null;
        const urlTakenOver = isNewerPluginCustomTarget(latestUrl, prepared.baseUrl);
        if (urlTakenOver) {
            resetApplyConfirmIfCurrent(applySeq);
            agToast('warning', '接入已取消：等待期间设置已切换到新的插件目标，保留当前 Custom 设置与凭据，未清理。');
        } else {
            const cleanupBaseline = { url: prepared.baseUrl, model: name };
            const cleanupResult = await cleanupCustomKey(undefined, { force: true, attemptId });
            const cleanupSkipped = isPlainObj(cleanupResult) && cleanupResult.skipped === true;
            const cleared = isPlainObj(cleanupResult) && cleanupResult.cleared === true;
            const diskUrlChanged = releaseDiskDriftedFromAttempt(
                cleanupResult, prepared.baseUrl, name,
            );
            let restoreOutcome = null;
            if (cleared && !diskUrlChanged
                && canRestoreRelayApplySnapshot(applyPresetSeq, prepared.baseUrl, name)) {
                restoreOutcome = await restoreSnapshotAfterRelease(
                    settings, snapshot, applyPresetSeq, cleanupBaseline,
                );
            } else if (cleared && !diskUrlChanged) {
                alignMemoryAfterReleaseWithoutRestore(settings, snapshot, prepared.baseUrl, name);
            } else if (cleared) {
                if (!applyReleaseSettingsSnapshot(cleanupResult, settings, syncStart)) void refreshStatus();
            }
            resetApplyConfirmIfCurrent(applySeq);
            if (cleanupSkipped) {
                agToast('warning', '接入已取消：等待期间当前 Custom 设置已被新的接入接管，保留当前凭据，未清理。');
            } else if (restoreOutcome) {
                agToast('warning', restoreOutcome.restored.ok
                    ? (restoreOutcome.keyRestored === false
                        ? '接入已取消：等待期间设置已变更，已清理本次写入的 relay credential 并回滚 custom_url/model，但原网关 key 未恢复，请重新接入模型。'
                        : '接入已取消：等待期间设置已变更，已清理本次写入的 relay credential 并恢复原 Custom 设置。')
                    : restoreOutcome.cleanupFailed
                        ? '接入已取消：等待期间设置已变更，已清理本次写入的 relay credential，但本次待激活凭据清理未确认；请重试清理或退出登录。'
                        : '接入已取消：等待期间设置已变更，已清理本次写入的 relay credential，但未能恢复原 Custom 模式，请检查设置。');
            } else if (cleared && diskUrlChanged) {
                agToast('warning', '接入已取消：等待期间其他页面已修改 Custom 设置，已清理本次写入的 relay credential，未覆盖当前设置。');
            } else {
                agToast('warning', cleared
                    ? '接入已取消：等待期间设置已变更，已清理本次写入的 relay credential，未切换对话补全源。'
                    : '接入已取消：等待期间设置已变更，凭据可能残留，请重试清理或退出登录。');
            }
        }
        if (applySeq === modelRequestSeq && modelDialog && modelDialog.open) modelDialog.close();
        renderModels();
        renderAntitrunc();
        return;
    }

    antitrunc.customKeyPresent = true;
    resetCustomCleanupThrottle();
    syncNativeCustomModelSelect(name);
    if (switchSource === true) switchToCustomSource(settings);
    syncNativeCustomModelSelect(name);
    if (applySeq === modelRequestSeq && applyPresetSeq === presetChangeSeq
        && currentCustomUrlValue() === prepared.baseUrl) {
        await reassertCustomModel(name);
    }
    syncNativeCustomDisplay(name, prepared.baseUrl);
    if (applySeq !== modelRequestSeq) return;
    agToast('success', switchSource
        ? `已接入模型：${name}（协议面：${prepared.face}，经本地中继；对话补全源已切换为 Custom）。`
        : `已接入模型：${name}（协议面：${prepared.face}，经本地中继）。`);
    if (modelDialog && modelDialog.open) modelDialog.close();
    renderModels();
    renderAntitrunc();
}

function openPanel() {
    if (!els) return;
    void estimateContextMeter(); // 面板打开时对当前 chat 估算一次（fire-and-forget）。
    // G7：面板打开时也刷新状态（同时触发服务端机会式探活）。
    void refreshStatus();
    // 面板打开时按 reload.mjs 的 ±5 规则核对来源与记录坐标。
    void runMemoryReloadPass({ notifyStale: true });
    const drawer = document.getElementById('rm_extensions_block');
    if (drawer && drawer.classList.contains('closedDrawer')) {
        const toggle = document.querySelector('#extensions-settings-button .drawer-icon');
        if (toggle) toggle.click();
    }
    // 快捷按钮打开面板时展开本插件折叠块；用户仍可点标题栏重新收起。
    if (els.drawerIcon && els.drawerIcon.classList.contains('down')) {
        els.headerToggle.click();
    } else if (els.drawerIcon && els.drawerIcon.classList.contains('up')) {
        // 插件块已经是展开态（外层扩展抽屉先前被关掉过，内层 icon 仍是 up）：
        // 此时点 header 只会把它收起来，不会触发 inline-drawer-toggle，摘要
        // 就一直不会取。这里补一次与展开等价的取数。
        void refreshAccountSummary();
        ensureStatusRefresh(true);
    }
    window.setTimeout(() => {
        els.panel.scrollIntoView({ block: 'center' });
        els.panel.focus({ preventScroll: true });
    }, 60);
}

async function request(path, options = {}) {
    // 只有超时是有限数才建计时器与 AbortController：/plan 传 Infinity（不设
    // 超时，由用户手动重试），其余请求不传时仍是 10 秒。
    const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : 10000;
    const controller = Number.isFinite(timeoutMs) ? new AbortController() : null;
    const timer = controller === null
        ? null
        : window.setTimeout(() => controller.abort(), timeoutMs);
    // 用户主动取消（options.signal）：没有计时器时直接用外部 signal，有计时器时
    // 与计时器联动。它不是超时，/plan 的不设超时不变。
    const external = options.signal && typeof options.signal.addEventListener === 'function'
        ? options.signal
        : null;
    if (controller !== null && external !== null) {
        external.addEventListener('abort', () => controller.abort(), { once: true });
    }
    const signal = controller !== null
        ? controller.signal
        : (external !== null ? external : undefined);
    try {
        const headers = ctx && typeof ctx.getRequestHeaders === 'function'
            ? ctx.getRequestHeaders()
            : { 'Content-Type': 'application/json' };
        if (typeof nativeFetch !== 'function') {
            return { ok: false, status: 0, json: null, error: { code: 'network_error', message: '网络请求失败' } };
        }
        const response = await nativeFetch(`${ROUTE}${path}`, {
            method: options.method || 'GET',
            headers,
            signal,
            body: options.body,
        });
        const text = await response.text();
        if (text.length > L.MAX_RESPONSE_BYTES) {
            return { ok: false, status: response.status, json: null, error: { code: 'response_too_large', message: '响应过大' } };
        }
        let json = null;
        if (text) {
            try {
                json = JSON.parse(text);
            } catch {
                json = null;
            }
        }
        return { ok: response.ok, status: response.status, json, text };
    } catch (error) {
        const timedOut = error && error.name === 'AbortError';
        return {
            ok: false,
            status: 0,
            json: null,
            error: {
                code: timedOut ? 'timeout' : 'network_error',
                message: timedOut ? '请求超时' : '网络请求失败',
            },
        };
    } finally {
        if (timer !== null) window.clearTimeout(timer);
    }
}

function errorFrom(result, fallback) {
    const nested = result && result.json && result.json.error;
    if (nested && typeof nested === 'object'
        && (typeof nested.code === 'string' || typeof nested.message === 'string')) {
        return {
            code: typeof nested.code === 'string' ? nested.code : 'request_failed',
            message: typeof nested.message === 'string' && nested.message ? nested.message : fallback,
        };
    }
    if (result && result.error) return result.error;
    return { code: 'request_failed', message: fallback };
}

function describeError(result, fallback) {
    const error = errorFrom(result, fallback);
    const http = result && result.status ? `HTTP ${result.status}` : '无响应';
    return `${http} · ${error.code}：${error.message}`;
}

// H4：账号切换/重新授权时清空所有按账号缓存的数据。不触碰防截断预设缓存
// （那是预设内容指纹，不含账号数据）；上下文计量也随之归零等待重算。
function clearAuthorizedCaches() {
    state.keys = null;
    state.keysError = null;
    state.models = null;
    state.modelsError = null;
    state.modelHealth = null;
    state.modelHealthError = null;
    state.balance = null;
    state.balanceError = null;
    state.contextMeter = { used: null, max: null };
    // 摘要也属「某条绑定下的数据」，必须随世代清掉：它是唯一会被渲染成
    // 具体金额的区块，残留等于把上一个账号的钱数画在新绑定下。
    state.summary = null;
    state.summaryError = null;
    state.summaryGeneration = '';
    state.quotaBindingConflict = false;
    state.quotaConflictHoldStatus = false;
    // 旧世代请求的 pending 标记一并复位；旧响应返回时会因世代不符被丢弃。
    state.keysPending = false;
    state.modelsPending = false;
    state.modelHealthPending = false;
    state.balancePending = false;
    state.summaryPending = false;
}

// H4：授权态身份判定。服务端不返回登录凭据，以 username 为账号标识；每次
// “从未授权 → 授权”或 username 变化视为一次连接世代切换（同用户名重新登录
// 也因 wasAuthorized 复位而算新世代）。
function noteAuthorizedIdentity(value) {
    const identity = typeof value.username === 'string' && value.username.length > 0
        ? value.username
        : null;
    if (!state.wasAuthorized || state.authIdentity !== identity) {
        state.authIdentity = identity;
        state.authGeneration += 1;
        clearAuthorizedCaches();
        // I2：approved/renewed 登录会让服务端重新持有（并可能同步）插件 key，
        // 旧的同 URL 清理节流窗口随之作废。
        resetCustomCleanupThrottle();
        return true;
    }
    return false;
}

async function waitForStatusRelaySync() {
    const pending = relayStatusSyncInFlight;
    if (!pending) return;
    try {
        await pending;
    } catch {
        // 状态同步失败不阻塞本次接入；服务端仍按自身状态校验。
    }
}

// 设计稿 §4.7/§4.9：状态刷新时若当前 Custom 源指向固定 relay 目标，触发
// 受保护的 POST /relay-sync 做幂等确认/补同步（服务端负责全部前置与写入校验）。
async function syncRelayAfterStatus() {
    if (relayStatusSyncInFlight) return;
    if (applyFlowActive > 0) return;
    if (state.logoutPending || state.connectPending) return;
    if (modelDialog && modelDialog.open) return;
    const settings = freshChatSettings();
    if (!settings || !L.isPluginRelayCustomUrl(settings.custom_url)) return;
    if (!L.isAuthorized(state.status)) return;
    const relay = state.status && state.status.value ? state.status.value.relay : null;
    if (!relay || !Array.isArray(relay.faces) || relay.faces.length === 0) return;
    const start = captureSettingsSnapshotStart();
    const run = (async () => {
        try {
            const result = await request('/relay-sync', { method: 'POST', body: '{}' });
            if (result && !result.ok
                && (isSettingsChangedResult(result) || isBindingChangedResult(result))) {
                // 服务端报告磁盘设置已漂移/绑定已变并附带可读快照时，按字段
                // 校验新鲜度：只对齐请求期间未被用户改过的字段，丢弃的字段
                // 保留用户新值并刷新 /status。
                applyServerSettingsSnapshotIfFresh(result, settings, start);
            }
        } catch {
            // 失败不阻塞状态渲染；服务端在下次插件路由/启动时继续 fail-closed 复核。
        }
    })();
    relayStatusSyncInFlight = run;
    try {
        await run;
    } finally {
        if (relayStatusSyncInFlight === run) relayStatusSyncInFlight = null;
    }
}

async function refreshStatus(connectSeqGuard) {
    if (!els) return;
    try {
        els.statusLine.textContent = '正在读取插件状态…';
        // 状态请求在途时面板和浮层保持一致，避免浮层继续显示旧状态。
        syncPopoverStatus();
    } catch {
        // 宿主 DOM 异常不得阻断刷新本身。
    }
    const seq = ++statusRequestSeq;
    // 刷新是「尽力而为」：全部调用点都是 void（周期 timer、各处触发），没有
    // 一处处理异常。渲染阶段抛错若原样传出，会变成无人等待的未处理拒绝。
    // 这里用两条独立链条：statusInflight 供焦点回调等待（必须永不拒绝），
    // 刷新本身仍在这里把异常收住。
    const run = refreshStatusInner(seq, connectSeqGuard);
    statusInflight = run.then(() => undefined, () => undefined);
    try {
        await run;
    } catch {
        // 本轮状态没算完，留给下一轮刷新。
    }
}

async function refreshStatusInner(seq, connectSeqGuard) {
    // 绑定冲突只能由「冲突之后发起」的状态请求解除；请求在途中新发生的
    // 冲突（序号变了）说明这次响应早于冲突，不能拿来解除。
    const conflictSeq = state.quotaConflictSeq;
    // 清错资格线在发起时采集（见 connectErrorSeq）。
    const seenErrorSeq = state.connectErrorSeq;
    const result = await request('/status');
    if (seq !== statusRequestSeq) return;
    // 调用方属于某个连接会话时，会话已切换说明这次响应描述的是旧会话。
    // 不应用它（否则旧 authorized 会把新会话的等待授权提示和按钮状态改回去）。
    // 只恢复状态行、冲掉入口的「正在读取…」，不整页重绘：缓存状态里的
    // connect_pending 可能在 logout 已停轮询之后重新拉起轮询（旧响应晚到）。
    if (connectSeqGuard !== undefined && connectSeqGuard !== state.connectPollSeq) {
        renderStatusLine();
        return;
    }
    if (!result.ok) {
        state.status = null;
        state.statusError = describeError(result, '插件状态不可用');
        renderStatus();
        return;
    }
    if (!result.json) {
        state.status = null;
        state.statusError = '状态响应不是 JSON';
        renderStatus();
        return;
    }
    const parsed = L.parseStatus(result.json);
    if (!parsed.ok) {
        state.status = null;
        state.statusError = `状态响应不符合契约（${parsed.reason}）`;
        renderStatus();
        return;
    }
    state.status = parsed;
    state.statusError = null;
    void syncRelayAfterStatus();
    // 服务端已给出合法状态：契约外响应造成的停轮询解除，下次 pending 可自动
    // 恢复。同时清掉那次契约错误，并在没有存活连接会话时收回回退链接——
    // 否则会长期显示致命错误文案或留下一条指向已失效请求的链接。
    // 只有「契约失败之后发起」的 /status 才有资格解除：失败前就在途的旧响应
    // 描述的是失败前的服务端状态，晚到一步会把仍存活的连接会话从 UI 抹掉
    //（清错误、收链接、不重启轮询）。判据与下面的连接错误清除同源。
    if (state.connectContractFailed
        && seenErrorSeq !== 0
        && seenErrorSeq === state.connectErrorSeq) {
        state.connectContractFailed = false;
        if (state.connectErrorKind === 'connect') clearConnectError();
        if (parsed.value.state !== 'pending' && parsed.value.connect_pending !== true) {
            hideConnectLink();
            state.connectFallback = false;
        }
    }
    if (L.isAuthorized(parsed) && !state.quotaConflictHoldStatus
        && conflictSeq === state.quotaConflictSeq) {
        if (state.quotaBindingConflict) state.summaryError = null;
        state.quotaBindingConflict = false;
        state.quotaConflictHoldStatus = false;
    }
    // 服务端此刻确认仍在同一条授权上（无在途连接会话）：上一次失败的重新
    // 连接已成过去，错误提示让位给正常授权态。只清连接类错误，退出的失败
    // 提示由退出流程自己管理。
    //
    // 这次请求必须在失败产生之后发起：发起时已经看到当前这条错误（序号
    // 相同）才有权清除。失败之前就在途的 /status 拿到的 authorized 描述的
    // 是失败前的服务端状态，它晚到一步就会把刚显示的失败提示擦掉。
    if (L.isAuthorized(parsed) && parsed.value.connect_pending !== true
        && state.connectErrorKind === 'connect'
        && seenErrorSeq !== 0
        && seenErrorSeq === state.connectErrorSeq) {
        clearConnectError();
    }
    renderStatus();
}

function statusStateLabel(value) {
    switch (value.state) {
        case 'authorized':
            return value.username ? `已授权：${value.username}` : '已授权';
        case 'pending':
            return '等待网页授权';
        case 'invalid':
            // 暂态与终态的主状态行必须一致地区分：紧挨着它的登录提示在暂态时
            // 写「正在确认登录状态…」，主行若仍写「登录已失效」，同一个面板
            // 会自相矛盾。
            return value.reason === 'login_invalid_pending' ? '正在确认登录状态' : '登录已失效';
        default:
            return '未连接';
    }
}

// 只重绘状态行：refreshStatus 入口会先写「正在读取插件状态…」，guard 失配时
// 这次响应描述的是旧会话，不能整页重绘——缓存状态里的 connect_pending 可能
// 重新拉起轮询/状态定时器。但读取文案也不能留在界面上。
function renderStatusLine() {
    if (!els || !els.statusLine) return;
    if (state.statusError || !state.status) {
        els.statusLine.textContent = `插件状态不可用：${state.statusError || '未知错误'}`;
        syncPopoverStatus();
        return;
    }
    // 「已授权」与「已连接」分层：connected 恒 false；st_connection 独立显示
    // 酒馆侧连接。服务端固定 unknown，UI 在 ctx.onlineStatus 可用时读取 ST
    // 自身三态（connected/disconnected/unknown）；不可用则不显示“已连接”。
    const liveState = L.stConnectionState(ctx && typeof ctx.onlineStatus === 'string'
        ? ctx.onlineStatus
        : null);
    const stText = liveState === 'connected' ? '已连接' : liveState === 'disconnected' ? '未连接' : '未知';
    els.statusLine.textContent = `${statusStateLabel(state.status.value)} · 酒馆连接：${stText}`;
    syncPopoverStatus();
}

function renderStatus() {
    renderStatusPanel();
    syncPopoverStatus();
}

function renderStatusPanel() {
    if (!els) return;
    refreshCtx();
    if (state.statusError || !state.status) {
        els.statusLine.textContent = `插件状态不可用：${state.statusError || '未知错误'}`;
        els.dot.className = 'ag-dot ag-dot-error';
        for (const face of STATUS_KEYS) {
            els.chips[face].textContent = `${face}：未知`;
            els.chips[face].className = 'ag-chip';
        }
        els.loginNote.textContent = '尚未取得后端状态；连接请求可能直接返回错误。';
        els.logoutButton.hidden = true;
        // 状态失败分支同样要复位按钮：doLogout 会把登录按钮置成 disabled
        //「正在连接…」，若这里不复位、又恰好赶上 /status 失败，按钮会一直卡死。
        els.loginButton.textContent = state.connectPending && !state.logoutPending ? '正在连接…' : '连接 Apercus';
        els.loginButton.disabled = state.connectPending;
        els.logoutButton.disabled = state.connectPending;
        state.wasAuthorized = false;
        // 状态读失败不能永久停表：停掉的话一次网络抖动就让「换绑发现」彻底
        // 失效，防护形同不存在。这里保留周期（下次展开也会重建），只把本轮
        // 的渲染降级。
        ensureStatusRefresh(true);
        state.summary = null;
        state.summaryGeneration = '';
        state.summaryError = null;
        setQueryButtonsDisabled(true);
        renderKeys();
        renderModels();
        renderBalance();
        renderAccountSummary();
        renderContextMeter();
        updateQuick();
        renderAntitrunc();
        return;
    }

    const value = state.status.value;
    const authorized = L.isAuthorized(state.status);
    // 暂态失效（服务端已知登录坏了、本地收尾还没落定）：既不能按 authorized
    // 继续显示，也不能按终态处理——收尾可能马上成功。UI 侧只做两件事：保留
    // 有界复查（下面 ensureStatusRefresh），不动用户的任何设置。
    const transientInvalid = value.state === 'invalid'
        && value.reason === 'login_invalid_pending';
    // W9/W10：登录失效时按服务端确认的 Custom 清理结果处理：Custom 已清
    // 且 URL 仍指向网关 → 清空；Custom 未确认清理 → 强制清空 Custom URL，
    // 防止残留的网关 key 被发往第三方或重新激活的用户 key 被发往网关。
    // **只对终态 login_invalidated 执行**：暂态时清理还没落定，其旗标必然是
    // false/缺省，据此强清会抹掉用户自配的第三方 URL/模型，而那条绑定下一
    // 拍就可能被正常清掉。
    if (value.state === 'invalid' && value.reason === 'login_invalidated') {
        // Custom 归属未确认（custom_cleared=false）＝插件 key 可能仍在
        // api_key_custom 里：任何 URL 都可能把它发出去，所以每次看到都清。
        // 这不是自锁——自锁的根源是服务端对「从来没有过绑定」的空信封也写
        // 永久标记（已在 core.js 修掉）。真正的残余清理未确认时，反复清空
        // 是 DEPLOYMENT.md 承诺的保护行为；用户重新登录或点「重试清理」退出。
        // 已确认清干净时只清仍指向网关的 URL（幂等，不碰第三方配置）。
        void clearCustomUrlAfterLoginClear(value.custom_cleared !== true);
    }
    // H4：授权身份变化（username 变化或重新授权）→ 新的连接世代；清空旧账号
    // 缓存后再重新拉取。未授权时身份置空，下一次授权按新世代处理。
    const accountChanged = authorized ? noteAuthorizedIdentity(value) : false;
    if (!authorized) state.authIdentity = null;
    // 账户摘要的代际记账：/status 给的是「这条绑定现在的身份」。与已记下的
    // 不同（含变空）→ 已渲染的摘要立即清空。这正是「第二个标签用同名账号
    // 重绑」在本标签的发现路径：username 可能一样，代际一定变。
    const nextSummaryGeneration = authorized
        && typeof value.auth_generation === 'string' ? value.auth_generation : '';
    let summaryGenerationChanged = false;
    if (nextSummaryGeneration !== state.summaryGeneration) {
        state.summaryGeneration = nextSummaryGeneration;
        state.summary = null;
        state.summaryError = null;
        // 余额面同样按账号取数（stale 模式渲染的是生效档位），不能跨绑定残留。
        // 代际变了就是换了一条绑定，哪怕 username 相同。
        state.balance = null;
        state.balanceError = null;
        // 旧绑定的在途响应回来时要被丢弃：世代计数一并推进，与身份切换同路。
        // pending 必须一并复位——推进世代后旧响应在守卫处提前返回，不会再清
        // pending；不清就等于把四个按钮永久锁死（摘要面还会因 summaryPending
        // 恒真而彻底不再取数）。
        state.authGeneration += 1;
        // 旧绑定的缓存必须清掉：只补发查询的话，B 的响应回来之前 A 的脱敏
        // Key 与模型目录仍会渲染在 B 的状态下。
        state.keys = null;
        state.keysError = null;
        state.models = null;
        state.modelsError = null;
        state.modelHealth = null;
        state.modelHealthError = null;
        state.keysPending = false;
        state.modelsPending = false;
        state.modelHealthPending = false;
        state.balancePending = false;
        state.summaryPending = false;
        // 代际变了（含变空）＝绑定已重新确认：冲突标记随绑定数据一起作废。
        state.quotaBindingConflict = false;
        state.quotaConflictHoldStatus = false;
        summaryGenerationChanged = true;
    }
    // 注意：这里不解除绑定冲突。renderStatus 也会被酒馆 onlineStatus 事件用
    // 缓存的 status 直接调用，那种重绘不代表服务端重新确认过绑定。解除只发生
    // 在「冲突之后发起的 /status 响应」或摘要面成功取回时。
    renderStatusLine();
    let usable = false;
    for (const face of STATUS_KEYS) {
        const on = value.connected === true && value.protocols[face] === true;
        usable = usable || on;
        els.chips[face].textContent = `${face}：${on ? '已接通' : '未接通'}`;
        els.chips[face].className = `ag-chip ${on ? 'ag-chip-on' : 'ag-chip-off'}`;
    }
    els.dot.className = `ag-dot ${usable ? 'ag-dot-ok' : value.state === 'not_connected' || value.state === 'invalid' ? 'ag-dot-error' : 'ag-dot-warn'}`;

    // 一次失败的重新连接之后，/status 若已重新确认同一条授权（无在途连接
    // 会话），旧错误就不该长期盖住正常授权提示——用户会以为登录没成，反复
    // 重点「连接」。清除动作放在 refreshStatusInner 里（拿到服务端确认后），
    // 这里只负责显示；退出登录的失败提示有自己的生命周期，不在此清除。
    if (state.connectPending) {
        els.loginNote.textContent = state.logoutPending ? '正在退出登录…' : '正在发起连接…';
    } else if (state.connectPolling) {
        els.loginNote.textContent = '已打开网关授权页，等待网页授权…';
    } else if (state.connectError) {
        els.loginNote.textContent = `连接：${state.connectError}`;
    } else if (value.state === 'authorized') {
        els.loginNote.textContent = '已授权（不等于已连接：模型连接状态以酒馆为准）。';
    } else if (value.state === 'pending') {
        els.loginNote.textContent = '等待网关网页授权…';
    } else if (transientInvalid) {
        // 暂态：不下「已失效」的定论，也不引导用户重新连接（那会打断正在
        // 落地的清理）。等有界复查给出终态或恢复正常。
        els.loginNote.textContent = '正在确认登录状态…';
    } else if (value.state === 'invalid') {
        els.loginNote.textContent = '登录已失效或连接未完成，请重新点击“连接 Apercus”。';
    } else {
        els.loginNote.textContent = '尚未连接 Apercus 网关。';
    }
    els.loginButton.textContent = state.connectPending && !state.logoutPending ? '正在连接…' : '连接 Apercus';
    els.loginButton.disabled = state.connectPending;
    // G10：只有本地清理不完整时才会显示退出重试入口。清理已确认成功
    // （local_cleared/custom_cleared=true）时重试 logout 只会因无信封的
    // Custom 条目进入 uncertain 并强制清空用户设置，应改为重新连接提示。
    const cleanupIncomplete = value.local_cleared !== true || value.custom_cleared !== true;
    const retryLogout = value.state === 'invalid'
        && value.reason === 'login_invalidated'
        && cleanupIncomplete;
    els.logoutButton.hidden = !(authorized || retryLogout);
    els.logoutButton.textContent = retryLogout ? '退出登录（重试清理）' : '退出登录';
    els.logoutButton.disabled = state.connectPending;
    setQueryButtonsDisabled(!authorized);
    renderKeys();
    renderModels();
    renderBalance();
    renderAccountSummary();
    renderContextMeter();
    // H4：身份变化（首次授权/换账号）时清空缓存并自动拉一遍 key/模型/额度
    // （用户无需逐个点刷新）；同一账号的周期刷新不重复清空/重拉。
    if (authorized && accountChanged) {
        void refreshKeys();
        void refreshModels();
        void refreshBalance();
        void refreshAccountSummary();
        void estimateContextMeter();
    } else if (authorized && summaryGenerationChanged) {
        // 仅代际变了（同账号重绑，username 相同所以 accountChanged 为假）：
        // 被清空的缓存都得重取。漏掉任何一个，那一块就会一直空着——周期轮询
        // 只刷新 /status，不补这些面。Key 与模型目录同样按账号取数（脱敏 key
        // 上挂的是上一个账号的身份），也在换代时被清掉了。
        void refreshKeys();
        void refreshModels();
        void refreshBalance();
        void refreshAccountSummary();
    }
    if (authorized) state.wasAuthorized = true;
    else state.wasAuthorized = false;
    // G12/W1：pending 是服务端仍有存活连接请求的持久状态；页面刷新/第二标签
    // 打开面板时自动恢复 /connect/status 轮询（终态由轮询自身停止）。已授权
    // 时重新发起连接（换账号/续期）state 仍是 authorized，因此还看服务端的
    // connect_pending——只认 state 会漏掉这类会话，approved 交付无人领取。
    if ((value.state === 'pending' || value.connect_pending === true)
        && !state.connectPending && !state.connectContractFailed) {
        startConnectPolling();
    }
    // G7：授权态周期刷新；其他状态清理 interval。
    // 暂态失效也要留表：仅靠「用户下次展开/刷新」来收敛，会把一个稍后自动
    // 落定的清理拖成永久停在「正在确认登录状态」。短周期复查有界（一个
    // interval 周期），到点由服务端给出终态或恢复正常。
    ensureStatusRefresh(authorized || transientInvalid);
    updateQuick();
    renderAntitrunc();
}

function setQueryButtonsDisabled(disabled) {
    if (!els) return;
    els.keysButton.disabled = disabled || state.keysPending;
    els.modelsButton.disabled = disabled || state.modelsPending;
    if (els.modelHealthRefresh) {
        els.modelHealthRefresh.disabled = disabled || state.modelHealthPending || !modelHealthVisible();
    }
    els.balanceButton.disabled = disabled || state.balancePending;
    if (els.summaryBlock) {
        // 摘要没有独立按钮（随展开与身份变化自动取），这里只保持一致性。
        els.summaryBlock.setAttribute('aria-busy', state.summaryPending ? 'true' : 'false');
    }
}

function updateQuick() {
    if (!els || !els.quick) return;
    // pending（等网页授权）与 authorized 共用 warn 圆点，但读屏文案必须区分：
    // 按圆点推断会把「等待网页授权」读成「已授权」。
    const linkState = state.status && state.status.value && typeof state.status.value.state === 'string'
        ? state.status.value.state
        : '';
    const kind = linkState === 'pending'
        ? 'pending'
        : els.dot && els.dot.className.includes('ag-dot-ok')
            ? 'ok'
            : els.dot && els.dot.className.includes('ag-dot-warn')
                ? 'authorized'
                : els.dot && els.dot.className.includes('ag-dot-error') ? 'error' : 'unknown';
    const labels = {
        ok: 'Apercus Gateway：酒馆已连接',
        authorized: 'Apercus Gateway：已授权，酒馆连接状态未知',
        pending: 'Apercus Gateway：等待网页授权',
        error: 'Apercus Gateway：未连接或登录已失效',
        unknown: 'Apercus Gateway：状态未知',
    };
    els.quick.className = 'menu_button ag-quick';
    els.quick.setAttribute('aria-label', labels[kind]);
}

function stopConnectPolling() {
    state.connectPolling = false;
    // 序号自增作废在途响应；复位 in-flight 让下一次会话立即可轮询（旧请求的
    // finally 会因序号不符而不碰新会话的标记）。
    state.connectPollSeq += 1;
    state.connectPollInFlight = false;
    if (state.connectPollTimer !== null) {
        window.clearInterval(state.connectPollTimer);
        state.connectPollTimer = null;
    }
}

// G12：renderStatus 见到 pending（页面刷新/第二标签/多次打开面板）时自动恢复
// 连接轮询；终态（authorized/invalid）由 pollConnectOnceInner 负责停止。
function startConnectPolling() {
    if (state.connectPolling) return;
    state.connectPolling = true;
    state.connectPollSeq += 1;
    if (state.connectPollTimer !== null) {
        window.clearInterval(state.connectPollTimer);
        state.connectPollTimer = null;
    }
    state.connectPollTimer = window.setInterval(() => { void pollConnectOnce(); }, CONNECT_POLL_MS);
    void pollConnectOnce();
}

// G7：授权态每 60 分钟刷新一次 /status，触发服务端 1h 机会式登录探活/续期。
// logout / 失效 / 页面卸载都必须清掉这个 interval。
const STATUS_REFRESH_MS = 60 * 60 * 1000;
// 摘要区块展开且已授权时的短周期：换绑发现延迟从「最多 1 小时」压到「最多
// 1 分钟」。这是减少窗口，不是消除——残余窗口（≤1 个轮询周期，后台标签页
// 被节流时更长）是设计上接受的，验收按此写。
const STATUS_REFRESH_ACTIVE_MS = 60 * 1000;

function stopStatusRefresh() {
    if (state.statusRefreshTimer !== null) {
        window.clearInterval(state.statusRefreshTimer);
        state.statusRefreshTimer = null;
    }
    // 一并复位周期标记：否则「展开→收起」后 wanted 又变回旧值，新建的 timer
    // 会沿用上一次的周期（短周期不会收回去）。
    state.statusRefreshMs = 0;
}

function statusRefreshIntervalMs() {
    // 展开态由 ST 的 icon class 表达（up），但内层 icon 为 up 不等于用户看得见：
    // ST 的外层扩展抽屉（#rm_extensions_block）有自己的 closedDrawer 类，关掉它
    // 时内层 class 不会跟着变。两者都判定，否则整块面板藏起来后 60s 短周期
    // 还会一直跑。
    const inlineUp = !!(els && els.drawerIcon && els.drawerIcon.classList.contains('up'));
    const outer = document.getElementById('rm_extensions_block');
    const outerClosed = !!(outer && outer.classList.contains('closedDrawer'));
    return inlineUp && !outerClosed ? STATUS_REFRESH_ACTIVE_MS : STATUS_REFRESH_MS;
}

function ensureStatusRefresh(authorized) {
    if (!authorized) {
        stopStatusRefresh();
        return;
    }
    const wanted = statusRefreshIntervalMs();
    if (state.statusRefreshTimer !== null && state.statusRefreshMs === wanted) return;
    stopStatusRefresh();
    state.statusRefreshMs = wanted;
    state.statusRefreshTimer = window.setInterval(() => { void refreshStatus(); }, wanted);
    if (state.statusRefreshTimer && typeof state.statusRefreshTimer.unref === 'function') {
        // Node 测试宿主：不让周期 timer 阻止测试进程退出（浏览器 timer 是数字）。
        state.statusRefreshTimer.unref();
    }
}

function cleanupTimers() {
    stopConnectPolling();
    stopStatusRefresh();
}

function setConnectNote(message) {
    if (!els) return;
    els.loginNote.textContent = message;
}

// 错误与来源标记必须同生同灭：只清文本会让上一次的来源标签留到下一次
// 失败上，`connectErrorKind` 判断随之失效。
function clearConnectError() {
    state.connectError = null;
    state.connectErrorKind = null;
    state.connectErrorSeq = 0;
}

// 写入一条连接类错误：更新编号，让在途的旧 /status 失去清除资格。
function setConnectError(message, kind) {
    state.connectError = message;
    state.connectErrorKind = kind;
    if (kind === 'connect') {
        connectErrorSeq += 1;
        state.connectErrorSeq = connectErrorSeq;
    } else {
        state.connectErrorSeq = 0;
    }
}

function hideConnectLink() {
    if (!els || !els.connectLink) return;
    els.connectLink.hidden = true;
}

function showConnectLink(url) {
    if (!els || !els.connectLink) return;
    els.connectLink.href = url;
    els.connectLink.hidden = false;
}

function closeConnectWindow(authWindow) {
    if (!authWindow) return;
    try {
        authWindow.close();
    } catch {
        // 关闭失败不影响错误语义。
    }
}

// 连接面板：POST /connect 只拿 {status, authorize_url}；浏览器打开前校验地址
// 白名单（https + 固定网关域），非白名单域拒绝打开（不泄露到错误信息）。
// G11：点击时同步打开 about:blank 保留窗口引用，拿到地址后再设置 location；
// 绝不在 await 之后才 window.open（否则浏览器会拦截为“非用户手势”）。
// 被拦截时回退为可点击链接（地址仅在通过白名单后写入 href）。
// 轮询 GET /connect/status 每 5 秒一次；authorized / invalid 为终态，清定时器。
// 远端 username 只经 statusStateLabel 拼入字符串后以 textContent 渲染。
async function doConnect() {
    if (!els || state.connectPending) return;
    stopConnectPolling();
    hideConnectLink();
    state.connectPending = true;
    clearConnectError();
    state.connectContractFailed = false;
    state.connectStatus = null;
    state.connectFallback = false;
    renderStatus();

    // 必须发生在任何 await 之前：用户手势内同步开窗。
    let authWindow = null;
    try {
        if (els.loginButton && typeof window.open === 'function') {
            authWindow = window.open('about:blank', '_blank');
            if (authWindow) authWindow.opener = null;
        }
    } catch {
        authWindow = null;
    }

    const result = await request('/connect', { method: 'POST', body: '{}' });
    state.connectPending = false;
    if (!result.ok) {
        closeConnectWindow(authWindow);
        setConnectError(describeError(result, '连接请求失败'), 'connect');
        renderStatus();
        setConnectNote(`连接失败：${state.connectError}`);
        return;
    }
    const payload = isPlainObj(result.json) ? result.json : null;
    if (!payload || typeof payload.status !== 'string' || typeof payload.authorize_url !== 'string') {
        closeConnectWindow(authWindow);
        setConnectError('连接响应不符合契约', 'connect');
        renderStatus();
        setConnectNote('连接失败：网关返回了无法识别的响应。');
        return;
    }
    if (!L.isGatewayAuthorizeUrl(payload.authorize_url)) {
        closeConnectWindow(authWindow);
        setConnectError('授权页地址不在白名单域', 'connect');
        renderStatus();
        setConnectNote('已拒绝打开非白名单授权页地址；请稍后重试或联系网关管理员。');
        return;
    }
    let opened = false;
    if (authWindow) {
        try {
            authWindow.location.href = payload.authorize_url;
            opened = true;
        } catch {
            opened = false;
        }
    }
    state.connectFallback = !opened;
    if (!opened) {
        // 浏览器拦截了自动开窗：保留同一已校验地址作为可点击链接。
        showConnectLink(payload.authorize_url);
    } else {
        hideConnectLink();
    }
    startConnectPolling();
    renderStatus();
    if (!opened) {
        // renderStatus 会按 connectPolling 覆盖提示，最后再如实说明回退方式。
        setConnectNote('浏览器拦截了自动打开授权页，请点击上方“打开网关授权页”链接继续。');
    }
}

async function pollConnectOnce() {
    if (!state.connectPolling || state.connectPollInFlight) return;
    state.connectPollInFlight = true;
    const seq = state.connectPollSeq;
    try {
        await pollConnectOnceInner(seq);
    } finally {
        // 只清自己这一次：stop/start 之后的旧请求不得把新会话的 in-flight 复位。
        if (seq === state.connectPollSeq) state.connectPollInFlight = false;
    }
}

async function pollConnectOnceInner(seq) {
    if (!state.connectPolling || seq !== state.connectPollSeq) return;
    const result = await request('/connect/status');
    // await 期间可能已 stop（logout/换绑）或重启轮询：旧响应一律丢弃。
    if (!state.connectPolling || seq !== state.connectPollSeq) return;
    if (!result.ok || !isPlainObj(result.json)) {
        // 登录凭据失效/被拒是终态，继续每 5 秒空转只会刷同一个错误。
        if (result.status === 401 || result.status === 403) {
            stopConnectPolling();
            hideConnectLink();
            state.connectFallback = false;
            // 终态闩锁：缓存的 /status 可能仍是 pending，ST 的 onlineStatus
            // 事件会调 renderStatus 并按缓存再拉起一次轮询；置闩锁阻止空转。
            // 之后的合法 /status 会按 connectErrorSeq 新鲜度清闩锁并恢复。
            state.connectContractFailed = true;
            setConnectError(describeError(result, '连接状态查询失败'), 'connect');
            setConnectNote(`连接状态不可用：${state.connectError}`);
            return;
        }
        // 传输层失败保留轮询：下一次 5 秒自然重试。
        setConnectNote(`连接状态暂不可用：${describeError(result, '连接状态查询失败')}`);
        return;
    }
    const parsed = L.parseConnectStatus(result.json);
    if (!parsed.ok) {
        // 契约响应非法：fail-closed 停止轮询（不猜测状态）。用持久连接错误
        // 顶住 renderStatus 的自动恢复——否则缓存的 pending 会立即重启轮询，
        // 形成以网络往返为周期的紧循环，且错误提示同帧被“等待网页授权”覆盖。
        stopConnectPolling();
        state.connectContractFailed = true;
        // 这不是终态：合法的 /status 会清标记并自动恢复轮询。回退链接保留——
        // 弹窗被拦截的用户在恢复后仍需要它进入授权页。
        const message = `连接状态响应不符合契约（${parsed.reason}）。`;
        setConnectError(message, 'connect');
        setConnectNote(message);
        renderStatus();
        return;
    }
    state.connectStatus = parsed.value;
    if (parsed.value.status === 'authorized') {
        stopConnectPolling();
        // stopConnectPolling 已把自己这一轮的序号作废；记下当前序号，refreshStatus
        // 期间若又有新的连接/退出会话，旧结果不得覆盖新会话的提示与按钮。
        const settledSeq = state.connectPollSeq;
        hideConnectLink();
        state.connectFallback = false;
        state.connectPending = false;
        clearConnectError();
        // I2：approved 成功（服务端已写新信封）→ 旧的同 URL 清理节流窗口作废。
        resetCustomCleanupThrottle();
        // 身份以 /status 的结论为准；await 前不写可能属于旧账号的 username。
        setConnectNote('已授权，正在确认账号…');
        await refreshStatus(settledSeq);
        if (state.connectPollSeq !== settledSeq) return;
        // /status 失败或给出非授权状态时，以 renderStatus 的结论为准：不能凭
        // /connect/status 的 approved 结论把“已授权”和退出按钮写回去。
        if (state.statusError || !state.status || !L.isAuthorized(state.status)) return;
        // 身份以 /status 的结论为准：/connect/status 与 /status 可能描述不同账号
        // （跨标签换绑），提示不能写出 poll 响应里的旧身份。
        const confirmedUsername = state.status.value.username;
        if (els) els.logoutButton.hidden = false;
        setConnectNote(confirmedUsername
            ? `已授权：${confirmedUsername}。已授权不等于已连接，模型连接状态以酒馆为准。`
            : '已授权。已授权不等于已连接，模型连接状态以酒馆为准。');
        return;
    }
    if (parsed.value.status === 'invalid') {
        stopConnectPolling();
        hideConnectLink();
        state.connectFallback = false;
        setConnectError('连接未完成或已失效', 'connect');
        setConnectNote('连接未完成或已失效，请重新点击“连接 Apercus”。');
        await refreshStatus();
        return;
    }
    if (!state.connectFallback) {
        setConnectNote('已打开网关授权页，等待网页授权…');
    }
}

async function doLogout() {
    if (!els || state.connectPending) return;
    stopConnectPolling();
    // G7：退出期间不再周期刷新（请求完成后的 renderStatus 会按新状态重建）。
    stopStatusRefresh();
    state.connectPending = true;
    state.logoutPending = true;
    clearConnectError();
    // clearConnectError 会把序号清零；契约失败的解除判据依赖序号，若不在这里
    // 复位闩锁，之后任何 /status 的 seenErrorSeq 都是 0，闩锁永远解不开，
    // 轮询不再恢复、死链接也收不走。退出后会话已由服务端清理，复位是对称的。
    state.connectContractFailed = false;
    renderStatus();
    const result = await request('/logout', { method: 'POST', body: '{}' });
    state.connectPending = false;
    state.logoutPending = false;
    state.connectStatus = null;
    if (!result.ok) {
        const error = errorFrom(result, '退出登录请求失败');
        setConnectError(describeError(result, '退出登录请求失败'), 'logout');
        await refreshStatus();
        if (error.code === 'logout_local_clear_failed') {
            // 本地清理失败：服务端已保留失效标记，/status 不得再显示 authorized；
            // 提示用户重试或到门户兜底。
            setConnectNote(`退出登录失败：本地凭据未清理干净（${state.connectError}）。请重试，或到门户“退出所有酒馆插件”兜底。`);
        } else if (result.status === 0) {
            // 传输层失败：无法确认服务端是否执行过清理，不宣称“本地已清理”。
            setConnectNote(`退出登录请求未到达服务端（${state.connectError}）。请重试，或到门户“退出所有酒馆插件”兜底。`);
        } else {
            setConnectNote(`退出登录未完成：${state.connectError}。请重试，或到门户“退出所有酒馆插件”兜底。`);
        }
        return;
    }
    const payload = isPlainObj(result.json) ? result.json : null;
    const remoteRevoked = !!payload && payload.remote_revoked === true;
    const localCleared = !!payload && payload.local_cleared === true;
    if (!localCleared) {
        // 200 却没报告本地清干净：按 fail-closed 当失败提示，不显示“已退出”。
        setConnectError('响应未确认本地清理', 'logout');
        await refreshStatus();
        setConnectNote('退出登录状态未确认：请重试，或到门户“退出所有酒馆插件”兜底。');
        return;
    }
    // F11：服务端确认本地两命名空间已清；本地“插件持有 Custom key”记录归零。
    antitrunc.customKeyPresent = false;
    // 成功退出后连接会话已由服务端删除：回退链接指向的授权页已失效，收回。
    // 失败分支不收（服务端可能仍保留授权，用户需要重试或走门户）。
    hideConnectLink();
    state.connectFallback = false;
    // W9/W10：服务端确认两命名空间已清；若 Custom 清理结果不确定
    // (custom_cleared=false)，强制清空 Custom URL，避免残留 key 配对。
    const customClearConfirmed = payload.custom_cleared === true;
    const clearedCustom = await clearCustomUrlAfterLoginClear(!customClearConfirmed);
    // I2：会话已清，旧的同 URL 清理节流窗口不再有意义。
    resetCustomCleanupThrottle();
    // H4：退出登录即新世代，旧账号数据/在途响应一律作废。
    state.authGeneration += 1;
    state.authIdentity = null;
    state.wasAuthorized = false;
    clearAuthorizedCaches();
    await refreshStatus();
    if (!remoteRevoked) {
        // S2：远端撤销失败时本地仍已清理，但网关侧凭据可能仍有效。
        setConnectNote(clearedCustom
            ? '已退出本地登录；远端凭据可能仍有效，请到门户“退出所有酒馆插件”兜底撤销。已清空指向网关的 Custom URL/模型，请重新选择模型。'
            : '已退出本地登录；远端凭据可能仍有效，请到门户“退出所有酒馆插件”兜底撤销。');
    } else {
        setConnectNote(clearedCustom
            ? '已退出登录。已清空指向网关的 Custom URL/模型，请重新选择模型。'
            : '已退出登录。');
    }
}

// 查询面 409 not_connected 可能是「本地无登录」或「查询面 401 已清本地」；
// 服务端对后者使用固定的“登录已失效”文案。只有该文案才触发登录失效清理，
// 普通未连接不能清空用户 Custom 设置。
function isLoginInvalidResult(result) {
    const error = errorFrom(result, '');
    if (!result || result.status !== 409 || error.code !== 'not_connected') return false;
    const message = typeof error.message === 'string' ? error.message : '';
    return message.includes('登录已失效') || message.includes('登录已撤销');
}

function reportLoginInvalid(messageSetter) {
    messageSetter('登录已失效，请重新连接 Apercus 网关。');
    state.wasAuthorized = false;
    void refreshStatus();
}

// 查询面响应附带「服务端读取时的账号代际」。与本标签 /status 已确认的代际
// 不一致＝这条数据属于另一条绑定：多标签里另一标签完成重绑后，本标签仍停在
// 旧授权态，手动刷新会把新账号的 Key/模型/额度画在旧身份下。
//
// 三种情形分开：
//   - 响应不带代际（老服务端）：无法判定，退回既有的世代计数守卫；
//   - 本标签确认的代际为空（老信封回填暂时失败）：此刻没有可比对的锚，
//     带代际的响应同样不可信——不渲染，先让 /status 去补代际；
//   - 双方都有值：必须相等。
function queryGenerationStale(payload) {
    const generation = isPlainObj(payload) && typeof payload.auth_generation === 'string'
        ? payload.auth_generation
        : '';
    if (generation === '') return false;
    const confirmed = state.summaryGeneration;
    if (confirmed === '') return true;
    return generation !== confirmed;
}

async function refreshKeys() {
    if (!els || state.keysPending) return;
    if (!L.isAuthorized(state.status)) {
        renderKeys();
        return;
    }
    state.keysPending = true;
    setQueryButtonsDisabled(false);
    els.keysNote.textContent = '正在读取 Key 列表…';
    // H4：记录请求世代；账号切换后旧响应不得落到新账号的展示状态。
    const generation = state.authGeneration;
    const result = await request('/keys');
    if (generation !== state.authGeneration) return;
    state.keysPending = false;
    setQueryButtonsDisabled(!L.isAuthorized(state.status));

    if (!result.ok) {
        state.keys = null;
        if (isLoginInvalidResult(result)) {
            state.keysError = '登录已失效';
            renderKeys();
            reportLoginInvalid((message) => { els.keysNote.textContent = message; });
            return;
        }
        state.keysError = describeError(result, 'Key 列表请求失败');
        renderKeys();
        return;
    }
    if (!result.json) {
        state.keys = null;
        state.keysError = 'Key 列表响应不是 JSON';
        renderKeys();
        return;
    }
    if (queryGenerationStale(result.json)) {
        state.keys = null;
        state.keysError = null;
        renderKeys();
        void refreshStatus();
        return;
    }
    const parsed = L.keyListView(result.json);
    if (!parsed.ok) {
        state.keys = null;
        state.keysError = `Key 列表响应不符合契约（${parsed.reason}）`;
        renderKeys();
        return;
    }
    state.keys = parsed;
    state.keysError = null;
    renderKeys();
}

function renderKeys() {
    if (!els) return;
    clear(els.keysList);
    if (!L.isAuthorized(state.status)) {
        els.keysNote.textContent = '登录后可用。';
        return;
    }
    if (state.keysError) {
        els.keysNote.textContent = `Key 列表不可用：${state.keysError}`;
        els.keysNote.className = 'ag-note ag-warn';
        return;
    }
    if (!state.keys) {
        els.keysNote.textContent = '尚未加载 Key 列表。';
        els.keysNote.className = 'ag-note';
        return;
    }
    els.keysNote.textContent = `${state.keys.keys.length} 把 key（v1 恒一把）；只显示名称与脱敏标识。`;
    els.keysNote.className = 'ag-note';
    if (state.keys.keys.length === 0) {
        els.keysList.append(h('p', 'ag-empty', '账号下没有可用的 key。'));
        return;
    }
    for (const item of state.keys.keys) {
        const row = h('div', `ag-key-row${item.current ? ' ag-key-current' : ''}`);
        const top = h('div', 'ag-key-top');
        const name = h('span', 'ag-key-name');
        name.textContent = item.name;
        top.append(name, h('span', 'ag-key-masked', item.masked));
        if (item.current) top.append(h('span', 'ag-badge', '当前 key'));
        const status = h('span', 'ag-key-status', item.status === 'enabled' ? '启用' : item.status);
        row.append(top, status);
        els.keysList.append(row);
    }
}

function modelHealthVisible() {
    return L.isAuthorized(state.status) && !state.modelsError && !!state.models
        && Array.isArray(state.models.items) && state.models.items.length > 0;
}

function modelOptionLabel(item, currentModel) {
    const current = currentModel === item.name;
    const choice = L.faceForModelChoice(item, state.status);
    const selectable = !choice.disabled;
    const annotations = [];
    if (current) annotations.push('当前模型');
    else if (!selectable) annotations.push('未适配协议面');
    if (selectable && choice.face !== 'chat') annotations.push(`协议面 ${choice.face}`);
    if (state.modelHealth) {
        const health = state.modelHealth.items.find((entry) => entry.name === item.name);
        annotations.push(health ? health.successRate : '未知');
    }
    return annotations.length > 0 ? `${item.name}（${annotations.join(' · ')}）` : item.name;
}

function updateModelOptionLabels(select, currentModel) {
    if (!select) return;
    for (const option of select.children) {
        if (!option.value) continue;
        const item = state.models.items.find((entry) => entry.name === option.value);
        if (item) option.textContent = modelOptionLabel(item, currentModel);
    }
}

function syncModelOptionLabels() {
    if (!els || !modelHealthVisible()) return;
    const settings = freshChatSettings();
    const currentModel = settings && typeof settings.custom_model === 'string' ? settings.custom_model : null;
    updateModelOptionLabels(els.modelsSelect, currentModel);
    // 悬浮窗也先原地改字，避免 syncPopoverModels 因标签签名变化重建选项，
    // 把用户正展开的原生下拉关掉；结构确有变化时 syncPopoverModels 仍会重建。
    if (els.popover) updateModelOptionLabels(els.popover.modelSelect, currentModel);
    syncPopoverModels();
}

function modelHealthRowText(row) {
    const firstByte = row.ttftMsP50 === '—' ? '—' : `${row.ttftMsP50} ms`;
    const throughput = row.tpsP50 === '—' ? '—' : `${row.tpsP50} tok/s`;
    return `${row.name} · 成功率 ${row.successRate} · 样本 ${row.sampleCount}`
        + ` · 首字 P50 ${firstByte} · 速度 P50 ${throughput} · 最近观测 ${row.lastObservedAt}`;
}

function renderModelHealthBlock() {
    if (!els || !els.modelHealthDetails) return;
    const visible = modelHealthVisible();
    els.modelHealthDetails.hidden = !visible;
    els.modelHealthRefresh.disabled = !visible || state.modelHealthPending;
    clear(els.modelHealthRows);
    const count = state.modelHealth ? state.modelHealth.items.length : 0;
    els.modelHealthTitle.textContent = `模型表现（${count}）`;
    if (!visible) return;
    // 刷新在途时优先显示加载提示：上一轮失败的文案不能盖住在途重试。
    if (state.modelHealthError && !state.modelHealthPending) {
        els.modelHealthRows.append(h('p', 'ag-empty', '表现数据暂不可用。'));
        return;
    }
    if (!state.modelHealth) {
        els.modelHealthRows.append(h('p', 'ag-empty',
            state.modelHealthPending ? '正在读取模型表现…' : '尚未加载模型表现。'));
        return;
    }
    if (state.modelHealth.items.length === 0) {
        els.modelHealthRows.append(h('p', 'ag-empty', '暂无模型表现数据。'));
        return;
    }
    for (const row of state.modelHealth.items) {
        els.modelHealthRows.append(h('div', 'ag-model-health-row', modelHealthRowText(row)));
    }
}

function syncModelHealthView() {
    // 健康响应先到时 models 仍可能为空：此时只保留缓存，不提前展示。之后
    // renderModels 会用同一份缓存构建选项标签与明细，不需要合并两次响应。
    syncModelOptionLabels();
    renderModelHealthBlock();
}

async function refreshModelHealth() {
    if (!els || state.modelHealthPending) return;
    if (!L.isAuthorized(state.status)) {
        renderModelHealthBlock();
        return;
    }
    state.modelHealthPending = true;
    syncModelHealthView();
    const generation = state.authGeneration;
    const result = await request('/model-health');
    if (generation !== state.authGeneration) return;
    state.modelHealthPending = false;

    if (!result.ok) {
        state.modelHealth = null;
        if (isLoginInvalidResult(result)) {
            state.modelHealthError = '登录已失效';
            syncModelHealthView();
            reportLoginInvalid((message) => { els.modelsNote.textContent = message; });
            return;
        }
        state.modelHealthError = describeError(result, '模型表现请求失败');
        syncModelHealthView();
        return;
    }
    if (!result.json) {
        state.modelHealth = null;
        state.modelHealthError = '模型表现响应不是 JSON';
        syncModelHealthView();
        return;
    }
    if (queryGenerationStale(result.json)) {
        state.modelHealth = null;
        state.modelHealthError = null;
        syncModelHealthView();
        void refreshStatus();
        return;
    }
    const parsed = L.modelHealthView(result.json);
    if (!parsed.ok) {
        state.modelHealth = null;
        state.modelHealthError = `模型表现响应不符合契约（${parsed.reason}）`;
        syncModelHealthView();
        return;
    }
    state.modelHealth = parsed.value;
    state.modelHealthError = null;
    syncModelHealthView();
}

async function refreshModels() {
    if (!els || state.modelsPending) return;
    // 目录刷新期间连同下拉一起禁用「重新接入」：旧目录里的模型可能已不在新
    // 目录内，而 /apply-model 不复核成员资格，按钮留着就能提交一个刚被移除的
    // 模型。renderModels 在拿到结果后会按新目录重新决定可用态。
    if (els.modelsReapply) els.modelsReapply.disabled = true;
    if (!L.isAuthorized(state.status)) {
        renderModels();
        return;
    }
    state.modelsPending = true;
    setQueryButtonsDisabled(false);
    els.modelsSelect.disabled = true;
    if (els.popover) {
        // 与面板下拉同步进入禁用态：否则刷新在途时，悬浮窗仍能选中旧目录里
        // 即将被新目录移除的模型；确认弹窗捕获的是刷新前的名字，服务端又不
        // 复核成员资格，会绕过面板的旧目录防线。
        els.popover.modelSelect.disabled = true;
        els.popover.modelsNote.textContent = '正在读取模型目录…';
        els.popover.modelsNote.className = 'ag-note';
    }
    els.modelsNote.textContent = '正在读取模型目录…';
    // 目录与表现并行取数；健康按钮自身防抖，手动刷新目录也只开一条健康请求。
    void refreshModelHealth();
    const generation = state.authGeneration;
    const result = await request('/models');
    if (generation !== state.authGeneration) return;
    state.modelsPending = false;
    setQueryButtonsDisabled(!L.isAuthorized(state.status));

    if (!result.ok) {
        state.models = null;
        if (isLoginInvalidResult(result)) {
            state.modelsError = '登录已失效';
            renderModels();
            reportLoginInvalid((message) => { els.modelsNote.textContent = message; });
            return;
        }
        state.modelsError = describeError(result, '模型目录请求失败');
        renderModels();
        return;
    }
    if (!result.json) {
        state.models = null;
        state.modelsError = '模型目录响应不是 JSON';
        renderModels();
        return;
    }
    if (queryGenerationStale(result.json)) {
        state.models = null;
        state.modelsError = null;
        renderModels();
        void refreshStatus();
        return;
    }
    const parsed = L.classifyModelChoices(result.json);
    if (!parsed.ok) {
        state.models = null;
        state.modelsError = `模型目录响应不符合契约（${parsed.reason}）`;
        renderModels();
        return;
    }
    state.models = parsed;
    state.modelsError = null;
    syncContextIdentity();
    renderModels();
    renderContextMeter();
}

function renderModels() {
    renderModelsPanel();
    syncPopoverModels();
}

function renderModelsPanel() {
    if (!els) return;
    // 目录成功、失败、置空、未授权、空目录都走这一个可见性入口。
    renderModelHealthBlock();
    const select = els.modelsSelect;
    select.disabled = true;
    if (els.modelsReapply) els.modelsReapply.disabled = true;
    clear(select);

    if (!L.isAuthorized(state.status)) {
        select.append(modelPlaceholder('登录后可用'));
        els.modelsNote.textContent = '登录后可用。';
        els.modelsNote.className = 'ag-note';
        return;
    }
    // 刷新在途时重绘（周期 /status、focus 等）不得用旧目录数量盖掉加载提示；
    // 下拉仍由下方/末尾的 disabled 逻辑保持关闭。
    const loading = state.modelsPending;
    if (loading) {
        els.modelsNote.textContent = '正在读取模型目录…';
        els.modelsNote.className = 'ag-note';
    }
    if (state.modelsError && !loading) {
        select.append(modelPlaceholder('模型目录不可用'));
        els.modelsNote.textContent = `模型目录不可用：${state.modelsError}`;
        els.modelsNote.className = 'ag-note ag-warn';
        return;
    }
    if (!state.models) {
        select.append(modelPlaceholder(loading ? '正在读取模型目录…' : '尚未加载模型目录'));
        if (!loading) {
            els.modelsNote.textContent = '尚未加载模型目录。';
            els.modelsNote.className = 'ag-note';
        }
        return;
    }
    const notes = [`共 ${state.models.items.length} 条`, '选择后弹出确认（不代表已连接）'];
    if (state.models.invalidCount > 0) notes.push(`忽略 ${state.models.invalidCount} 条无效条目`);
    if (state.models.truncated) notes.push(`仅显示前 ${L.MAX_CATALOG_ITEMS} 条`);
    if (!loading) {
        els.modelsNote.textContent = notes.join(' · ');
        els.modelsNote.className = 'ag-note';
    }

    if (state.models.items.length === 0) {
        select.append(modelPlaceholder(loading ? '正在读取模型目录…' : '模型目录为空'));
        return;
    }

    const settings = freshChatSettings();
    const currentModel = settings && typeof settings.custom_model === 'string' ? settings.custom_model : null;
    let currentInCatalog = false;
    for (const item of state.models.items) {
        const current = currentModel === item.name;
        const option = h('option', '', modelOptionLabel(item, currentModel));
        option.value = item.name;
        option.disabled = !L.isModelSelectableWithRelay(item, true, state.status);
        if (current) currentInCatalog = true;
        select.append(option);
    }
    if (currentInCatalog) {
        select.value = currentModel;
        // 当前模型在目录里、且协议面可接入时启用「重新接入」，与下拉预选值
        // 同步；不在目录或不可接入则保持禁用，避免点了没反应。
        if (els.modelsReapply) {
            const currentItem = state.models.items.find((entry) => entry.name === currentModel);
            // 刷新在途时一律禁用：此刻的 items 是旧目录，旧目录里的模型可能已
            // 被新目录移除，而 /apply-model 不复核成员资格。
            els.modelsReapply.disabled = state.modelsPending
                || !(currentItem && L.isModelSelectableWithRelay(currentItem, true, state.status));
        }
    } else {
        const placeholder = modelPlaceholder(
            currentModel ? `当前：${currentModel}（不在目录中）` : '选择模型…',
        );
        select.insertBefore(placeholder, select.firstChild);
        select.value = '';
        if (els.modelsReapply) els.modelsReapply.disabled = true;
    }
    // 刷新在途时下拉也不得开放：它打开的是同一个不复核成员资格的
    // /apply-model，能提交的正是旧目录里刚被移除的那个模型。只禁按钮不禁
    // 下拉，等于把这道防线留在侧面。
    select.disabled = state.modelsPending;
}

function modelPlaceholder(label) {
    const option = h('option', '', label);
    option.value = '';
    option.disabled = true;
    return option;
}

async function refreshBalance() {
    if (!els || state.balancePending) return;
    if (!L.isAuthorized(state.status)) {
        renderBalance();
        return;
    }
    state.balancePending = true;
    setQueryButtonsDisabled(false);
    els.balanceNote.textContent = '正在读取额度…';
    const generation = state.authGeneration;
    // 冲突发生前发出的请求在落地时要作废；否则冲突标记被时间差解除后，
    // 旧绑定的余额会经收起态重新露出来。
    const conflictSeq = state.quotaConflictSeq;
    const result = await request('/balance');
    if (generation !== state.authGeneration) return;
    state.balancePending = false;
    setQueryButtonsDisabled(!L.isAuthorized(state.status));

    if (!result.ok) {
        state.balance = null;
        if (isLoginInvalidResult(result)) {
            markQuotaBindingConflict();
            renderAccountSummary();
            reportLoginInvalid((message) => { els.balanceNote.textContent = message; });
            return;
        }
        // 查询面 409 同样表示登录/绑定已变：旧摘要与余额都不能继续展示。
        if (result.status === 409) {
            markQuotaBindingConflict();
            renderAccountSummary();
            void refreshStatus();
            return;
        }
        // 获取失败显示「暂时无法获取」：不显示为零，也不影响登录态。
        state.balanceError = describeError(result, '额度请求失败');
        renderBalance();
        return;
    }
    if (!result.json) {
        state.balance = null;
        state.balanceError = '额度响应不是 JSON';
        renderBalance();
        return;
    }
    if (queryGenerationStale(result.json)) {
        state.balance = null;
        state.balanceError = null;
        markQuotaBindingConflict();
        renderAccountSummary();
        void refreshStatus();
        return;
    }
    const parsed = L.parseBalance(result.json);
    if (!parsed.ok) {
        state.balance = null;
        state.balanceError = `额度响应不符合契约（${parsed.reason}）`;
        renderBalance();
        return;
    }
    // 摘要面报过绑定冲突，或这条请求发出后发生过冲突：这次余额响应即便
    // 成功也不接收，等 /status 确认代际后再取——否则旧绑定的数字会经收起态
    // 重新露出来。
    if (state.quotaBindingConflict || conflictSeq !== state.quotaConflictSeq) {
        state.balance = null;
        state.balanceError = null;
        renderBalance();
        return;
    }
    state.balance = parsed.value;
    state.balanceError = null;
    renderBalance();
}

async function refreshAccountSummary() {
    if (!els || state.summaryPending) return;
    if (!L.isAuthorized(state.status)) {
        renderAccountSummary();
        return;
    }
    // 三路全等的其中两路：请求时必须已经有一个 /status 确认过的非空代际。
    // 空代际＝还不知道这条绑定是谁的，此时取数只会拿到一份无法配对的数据。
    const statusGeneration = state.summaryGeneration;
    if (statusGeneration === '') {
        renderAccountSummary();
        return;
    }
    state.summaryPending = true;
    setQueryButtonsDisabled(false);
    const requestGeneration = statusGeneration;
    const generation = state.authGeneration;
    // 请求发出后若发生过绑定冲突，这次响应（无论成功或失败）都不再采信；
    // 否则一个早于冲突的 A 代际 200 会借三路全等把旧金额重新画出来。
    const conflictSeq = state.quotaConflictSeq;
    const result = await request('/account-summary');
    // 世代守卫必须先于复位 pending：换号时旧请求若先清 pending，新绑定同时
    // 发起的请求就失去了「已有在途」标记，手动刷新能再起一次，两次响应可能
    // 乱序落地、旧数据覆盖新数据。
    if (generation !== state.authGeneration) return;
    state.summaryPending = false;
    setQueryButtonsDisabled(!L.isAuthorized(state.status));
    if (conflictSeq !== state.quotaConflictSeq) {
        renderAccountSummary();
        return;
    }

    if (!result.ok) {
        state.summary = null;
        if (isLoginInvalidResult(result)) {
            state.summaryError = '登录已失效';
            markQuotaBindingConflict();
            renderAccountSummary();
            reportLoginInvalid((message) => { els.summaryNote.textContent = message; });
            return;
        }
        // 403/503 是契约里的两条降级臂，文案分开；其余折叠为通用不可用。
        state.summaryError = describeSummaryError(result);
        // 摘要面回 409 意味着本标签的登录/绑定已不可信（binding_changed /
        // not_connected / logout_in_flight）：旧钱包快照同样作废，并立刻重查
        // /status，不能拿旧绑定的数字做回退。
        if (result.status === 409) {
            const code = result.json && result.json.error && result.json.error.code;
            // 退出流程尚未撤完远程凭据：同代际的 authorized /status 也不能
            // 解除该冲突，必须等绑定变化或摘要面重新取回成功。
            markQuotaBindingConflict(code === 'logout_in_flight');
            renderAccountSummary();
            void refreshStatus();
            return;
        }
        renderAccountSummary();
        return;
    }
    if (!result.json) {
        state.summary = null;
        state.summaryError = '额度响应不是 JSON';
        renderAccountSummary();
        return;
    }
    const parsed = L.parseAccountSummaryEnvelope(result.json);
    if (!parsed.ok) {
        state.summary = null;
        state.summaryError = `额度响应不符合契约（${parsed.reason}）`;
        renderAccountSummary();
        return;
    }
    // 三路全等：响应携带的代际 == 最近一次 /status 确认的 == 发起时记录的。
    // 任一不等即丢弃——这是「同名账号重绑后旧余额挂在新绑定下」的唯一闸门。
    if (!L.summaryGenerationMatches(parsed.value.generation, state.summaryGeneration, requestGeneration)) {
        state.summary = null;
        state.summaryError = null;
        // 响应代际与本标签确认的不一致：这次摘要不可信，旧钱包缓存同样不可信。
        markQuotaBindingConflict();
        renderAccountSummary();
        return;
    }
    state.summary = parsed.value;
    state.summaryError = null;
    state.quotaBindingConflict = false;
    state.quotaConflictHoldStatus = false;
    renderAccountSummary();
}

// 摘要错误 → 用户可读文案。403 与 503 的 code 由服务端白名单透传，这里只做
// 展示映射；未识别的错误一律给通用降级，不让调用方从文本里读出账号状态。
function describeSummaryError(result) {
    const code = result && result.json && result.json.error && result.json.error.code;
    if (code === 'quota_relation_invalid') {
        return '通行证账户关系不可用，请到门户确认账户绑定';
    }
    if (code === 'quota_unavailable') {
        return '额度服务暂不可用，请到门户查看';
    }
    if (code === 'logout_in_flight') {
        return '正在退出登录';
    }
    if (code === 'binding_changed') {
        return '登录状态已变更，请稍后重试';
    }
    return describeError(result, '额度请求失败');
}

// 摘要面判定本标签的绑定已不可信（409 或代际不符）：旧钱包快照一并作废。
// quotaConflictSeq 自增，使冲突发生前发出的在途余额响应在落地时被丢弃——
// 即使冲突标记随后被一次新的 /status 解除，旧响应也不能借机回填预览。
function markQuotaBindingConflict(holdStatus = false) {
    state.quotaBindingConflict = true;
    state.quotaConflictSeq += 1;
    state.quotaConflictHoldStatus = state.quotaConflictHoldStatus || holdStatus === true;
    state.balance = null;
    state.balanceError = null;
    // 摘要同属这条绑定；留 summaryError 给调用方写降级文案。
    state.summary = null;
}

// 收起态只显示一个数：摘要的 total_remaining 是账权权威；摘要不可用时才回退
// 旧钱包。摘要可用时隐藏旧钱包快照组——两套数字并排会让人误读哪个才可用。
function quotaPreviewShowsLegacyWeekly() {
    return L.isAuthorized(state.status)
        && !state.quotaBindingConflict
        // 只在首次加载（还没有任何已落定的摘要结果）时让位给占位；
        // 降级态再次刷新时继续显示已落定的回退值，避免闪动。
        && !(state.summaryPending && state.summaryError === null)
        && state.summary === null
        && state.balance !== null
        && state.balance.wallet_stale !== true
        && state.balance.needs_refresh !== true;
}

function renderQuotaPreview() {
    if (!els) return;
    let label = '当前剩余额度';
    let value = '—';
    let stateClass = '';
    if (!L.isAuthorized(state.status)) {
        value = '登录后可用';
    } else if (state.quotaBindingConflict) {
        // 绑定冲突未确认前不画任何数字（含旧钱包回退）。
        value = '暂不可用';
        stateClass = ' ag-quota-warn';
    } else if (state.summary !== null) {
        const formatted = L.formatMicroAmount(state.summary.summary.total_remaining);
        value = formatted === null ? '未知' : formatted;
    } else if (state.summaryPending && state.summaryError === null) {
        // 首次加载摘要（还没有落定结果）：旧钱包的「本周剩余」不是账权权威，
        // 先别闪出来，用既有「尚未加载」占位；摘要落定后再决定显示摘要还是
        // 回退旧钱包。降级态再次刷新不走这里，保留已显示的回退值。
        value = '尚未加载';
    } else if (quotaPreviewShowsLegacyWeekly()) {
        label = '本周剩余';
        value = state.balance.weekly_quota_remaining;
    } else if (state.summaryError || state.balanceError
        || (state.balance && state.balance.needs_refresh === true)) {
        value = '暂不可用';
        stateClass = ' ag-quota-warn';
    } else if (state.balance) {
        value = '请到门户查看';
    } else {
        value = '尚未加载';
    }
    els.quotaPreviewLabel.textContent = label;
    els.quotaPreviewValue.textContent = value;
    els.quotaPreviewValue.className = `ag-quota-value${stateClass}`;
    els.balanceGroup.hidden = state.summary !== null
        || (state.summaryPending && state.summaryError === null);
}

function renderAccountSummary() {
    if (!els) return;
    // 摘要状态变化会切换降级分组与收起态口径：旧钱包明细必须按当前状态
    // 一起重建，否则绑定冲突清空余额后，展开仍会看到上一次渲染的旧行。
    renderBalance();
    clear(els.summaryList);
    const authorized = L.isAuthorized(state.status);
    // 代际未知或未授权：整块隐藏。这是「不展示可能属于别人的数字」的硬线——
    // 代际为空时宁可什么都不显示。
    if (!authorized || state.summaryGeneration === '') {
        els.summaryBlock.hidden = true;
        return;
    }
    // 门户链接挂在这一块自己身上，不依赖余额面是否成功：摘要降级时恰恰最需要
    // 一个「去门户看真数」的入口。
    const portalLine = h('div', 'ag-kv');
    portalLine.append(h('span', '', '权威数据'));
    const portalLink = h('a', 'ag-note ag-connect-link', '打开门户账单页');
    portalLink.href = L.PORTAL_BILLING_URL;
    portalLink.target = '_blank';
    portalLink.rel = 'noopener noreferrer';
    portalLine.append(portalLink);
    // 已授权且代际确认，但这一次取数失败：保留区块，展示降级文案（不画 0）。
    if (state.summary === null) {
        if (state.summaryError) {
            els.summaryBlock.hidden = false;
            els.summaryList.append(portalLine);
            els.summaryNote.textContent = `余额暂不可用：${state.summaryError}。请到门户查看。`;
        } else {
            els.summaryBlock.hidden = true;
        }
        return;
    }
    els.summaryBlock.hidden = false;
    const { rows } = L.accountSummaryRows(state.summary.summary);
    for (const row of rows) {
        // 总剩余已在收起态的大字里；明细不再重复同一笔数字。
        if (row.key === 'total_remaining') continue;
        const line = document.createElement('div');
        line.className = 'ag-kv';
        const label = document.createElement('span');
        label.textContent = row.label;
        const value = document.createElement('span');
        value.textContent = row.value === null ? '未知' : row.value;
        line.append(label, value);
        els.summaryList.append(line);
    }
    els.summaryList.append(portalLine);
    els.summaryNote.textContent = `观察时刻：${formatObservedAt(state.summary.summary.observed_at)} UTC`;
}

// 观察时刻：契约只给 observed_at 下限（≥1），没有上限。Date 的合法范围远小于
// Number.MAX_SAFE_INTEGER，越界时 toISOString 会抛，这里降级成「未知」而不是
// 让一次渲染把整个面板打挂。
function formatObservedAt(seconds) {
    if (!Number.isSafeInteger(seconds) || seconds < 1) return '未知';
    const date = new Date(seconds * 1000);
    if (Number.isNaN(date.getTime())) return '未知';
    return date.toISOString().replace('T', ' ').slice(0, 19);
}

function renderBalance() {
    renderBalancePanel();
    syncPopoverQuota();
}

function renderBalancePanel() {
    if (!els) return;
    renderQuotaPreview();
    clear(els.balanceList);
    if (!L.isAuthorized(state.status)) {
        els.balanceNote.textContent = '登录后可用。';
        els.balanceNote.className = 'ag-note';
        renderContextMeter();
        return;
    }
    if (state.balanceError) {
        els.balanceNote.textContent = `暂时无法获取额度：${state.balanceError}`;
        els.balanceNote.className = 'ag-note ag-warn';
        renderContextMeter();
        return;
    }
    if (!state.balance) {
        els.balanceNote.textContent = '尚未加载额度。';
        els.balanceNote.className = 'ag-note';
        renderContextMeter();
        return;
    }
    const view = L.balanceRows(state.balance);
    for (const row of view.rows) {
        // 本周剩余已在收起态大字里；明细不再重复同一笔数字。
        if (row.key === 'weekly_quota_remaining' && quotaPreviewShowsLegacyWeekly()) continue;
        const line = h('div', 'ag-balance-row');
        line.append(h('span', 'ag-balance-label', row.label), h('span', 'ag-balance-value', row.value));
        els.balanceList.append(line);
    }
    // B3 计量两行：H/K 由 BigInt 校验，非法/缺失显「未知」；K 仅展示，客户端
    // 不做追加额计算。
    const thresholdRow = h('div', 'ag-balance-row');
    thresholdRow.append(
        h('span', 'ag-balance-label', '大输入惩罚阈值 H'),
        h('span', 'ag-balance-value', view.penalty.threshold ?? '未知'),
    );
    const multiplierRow = h('div', 'ag-balance-row');
    multiplierRow.append(
        h('span', 'ag-balance-label', '倍率 K'),
        h('span', 'ag-balance-value', `${view.penalty.multiplier ?? '未知'}（毫率，仅展示）`),
    );
    els.balanceList.append(thresholdRow, multiplierRow);
    // 通行证账权下门户是额度发放与剩余的权威展示面；插件只给固定域名入口，
    // 登录在门户页面内完成，不携带任何插件凭据。
    if (view.portalLink) {
        const portalLine = h('div', 'ag-balance-row');
        const link = h('a', 'ag-note ag-connect-link', '打开门户账单页');
        link.href = view.portalLink;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        portalLine.append(h('span', 'ag-balance-label', '剩余与发放'), link);
        els.balanceList.append(portalLine);
    }
    const meta = [];
    if (view.quotaDate === null) meta.push('账日：未设置');
    else meta.push(`账日：${view.quotaDate}`);
    meta.push(`观察时点：${view.observedAt}`);
    if (view.warning) {
        els.balanceNote.textContent = `${view.warning} ${meta.join(' · ')}`;
        els.balanceNote.className = 'ag-note ag-warn';
    } else {
        els.balanceNote.textContent = meta.join(' · ');
        els.balanceNote.className = 'ag-note';
    }
    renderContextMeter();
}

// ===== B3 旧计量口径（仅防截断建议 max_tokens 仍用）=====
// 预算优先级（F7）：getMaxPromptTokens → chatCompletionSettings 的
// openai_max_context - openai_max_tokens → ctx.maxContext。这里的函数只服务
// 防截断 max_tokens 建议；记忆上下文计量已改走插件 context-meter 与本地
// tokenizer / usage 锚点，不调用 ST getTokenCountAsync。

function readContextLimit() {
    refreshCtx();
    if (!ctx) return null;
    try {
        if (typeof ctx.getMaxPromptTokens === 'function') {
            const value = ctx.getMaxPromptTokens();
            // 存在即优先：无效返回值表示预算不可用，不回退到更粗的口径。
            return Number.isInteger(value) && value > 0 ? value : null;
        }
        const settings = isPlainObj(ctx.chatCompletionSettings) ? ctx.chatCompletionSettings : null;
        const budget = L.promptBudgetFromSettings(settings);
        if (budget !== null) return budget;
        // chat 配置齐全但预算 ≤0：这是明确的“预算不可用”，不得用 maxContext
        // 掩盖成可用预算。
        if (settings
            && Number.isInteger(settings.openai_max_context)
            && Number.isInteger(settings.openai_max_tokens)) {
            return null;
        }
        if (typeof ctx.maxContext === 'number') {
            return Number.isInteger(ctx.maxContext) && ctx.maxContext > 0 ? ctx.maxContext : null;
        }
    } catch {
        return null;
    }
    return null;
}

// 这两个入口都只驱动插件上下文计量器（本地 tokenizer / 官方预览 / 真实
// usage 锚定）；不调用 ST getTokenCountAsync，也不读取 ST 上下文预算。

async function estimateContextMeter() {
    refreshCtx();
    syncContextIdentity();
    if (contextMeter) {
        try {
            await contextMeter.refreshLocalNow({ calibrate: false });
        } catch {
            // 计量失败不打断面板或生成。
        }
    }
    renderContextMeter();
}

// 官方预览校准只消费 dry-run 组装出的完整请求；真实请求路径不在这里计数。
// ST 的 GENERATE_AFTER_DATA 在 Chat Completions 下给出 {prompt:[...]}（无
// model 字段），模型取当前插件所选模型。
function onGenerateAfterData(generateData, dryRun) {
    try {
        if (dryRun !== true || !isPlainObj(generateData)) return;
        const messages = Array.isArray(generateData.prompt)
            ? generateData.prompt
            : (Array.isArray(generateData.messages) ? generateData.messages : null);
        if (!messages || messages.length === 0) return;
        const model = currentPlanModel();
        if (typeof model !== 'string' || model.length === 0) return;
        const request = { model, messages };
        dryRunSeq += 1;
        latestDryRunRequest = request;
        if (contextMeter) contextMeter.notePreviewRequest(request, { dryRun: true });
    } catch {
        // 计量绝不打断生成。
    }
}

function renderContextMeter(view) {
    let currentView = view;
    if (!currentView) {
        if (contextMeter) {
            syncContextIdentity();
            currentView = contextMeter.getView();
        } else {
            currentView = { status: 'unavailable' };
        }
    }
    const token = MP.tokenView(currentView);
    if (els && els.meterLine) {
        const levelClass = !token.ok ? 'ag-meter'
            : token.level === 'over' ? 'ag-meter ag-meter-danger'
                : token.level === 'near' ? 'ag-meter ag-meter-warn' : 'ag-meter ag-meter-ok';
        els.meterLine.className = levelClass;
        els.meterLine.textContent = token.ok
            ? `上下文：${token.badgeLabel} · ${token.totalText} / 预算 ${token.budgetText}`
            : '上下文：计数不可用。';
    }
    if (!memEls || !memEls.tokenBadge) return;
    memEls.tokenBadge.textContent = token.badgeLabel;
    memEls.tokenBadge.className = token.badgeClass || 'ag-badge ag-token-badge';
    memEls.tokenLine.textContent = token.ok ? token.summaryText : '上下文计数暂不可用。';
    const metaParts = [token.metaText, token.stateText].filter((text) => typeof text === 'string' && text.length > 0);
    memEls.tokenMeta.textContent = metaParts.join(' · ');
    memEls.tokenBarFill.className = `ag-budget-fill ag-budget-${token.level}`;
    memEls.tokenBarFill.style.width = `${token.progressPercent}%`;
    clear(memEls.tokenBarFill);
    const segments = Array.isArray(token.segments) ? token.segments : [];
    for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        const fill = h('span', `ag-budget-seg ag-budget-seg-${index % 5}`);
        fill.style.width = `${segment.widthPercent}%`;
        fill.title = `${segment.label}：${segment.tokens}`;
        memEls.tokenBarFill.append(fill);
    }
    memEls.tokenBar.setAttribute('aria-label', token.ok
        ? `上下文预算 ${token.totalText} / ${token.budgetText}`
        : '上下文预算不可用');
    clear(memEls.tokenBreakdown);
    const rows = Array.isArray(token.componentRows) ? token.componentRows : [];
    if (rows.length === 0) {
        memEls.tokenBreakdown.append(h('p', 'ag-empty', '暂无组件明细。'));
    } else {
        for (const row of rows) {
            const line = h('div', 'ag-token-row');
            line.append(
                h('span', 'ag-token-row-label', row.label),
                h('span', 'ag-token-row-value', row.value),
            );
            memEls.tokenBreakdown.append(line);
        }
    }
}

// ===== B2 防截断分节：集成层 =====
// 依赖全部特性检测（事件名 / eventSource / getPresetManager / crypto.subtle，
// 任一缺失则整功能静默禁用）。注入只在 ST await 的
// CHAT_COMPLETION_SETTINGS_READY 监听里改 generate_data.custom_include_body，
// 绝不阻塞或改写原生成流程其余部分。

function detectAntitruncSupport() {
    if (!ctx) return false;
    // 非 https 部署（局域网 IP 直连）无 crypto.subtle → 指纹算不出来，整功能禁用。
    if (typeof globalThis.crypto?.subtle?.digest !== 'function') return false;
    const events = ctx.event_types;
    const eventSource = ctx.eventSource;
    if (!isPlainObj(events) || !eventSource || typeof eventSource.on !== 'function') return false;
    if (typeof events.PRESET_CHANGED !== 'string'
        || typeof events.CHAT_COMPLETION_SETTINGS_READY !== 'string') return false;
    return typeof ctx.getPresetManager === 'function';
}

// 规划通道 / 注入门控：只认「已授权」（state === 'authorized'）。「已授权」与
// 「已连接」分层——connected 恒 false；酒馆侧连接状态由 st_connection 单独展示。
// 未授权时按钮禁用、注入暂停（/plan 409 是预期 fail-closed）。
function isPlanBound() {
    return L.isAuthorized(state.status);
}

// B2 防截断分节只服务于 chat 网关直连模式：非 chat 面经固定回环 relay 使用
// 非 chat 协议，settings.custom_url 指向插件 relay 目标（或第三方/未就绪）时
// 不得调用 /plan 或注入 chat 请求级键。仅精确的网关数据面 base 视为 chat 网关模式。
function isAntitruncChatMode() {
    const settings = freshChatSettings();
    return !!settings
        && settings.chat_completion_source === 'custom'
        && settings.custom_url === L.GATEWAY_CUSTOM_BASE_URL;
}

// B2 注入/生成共用的目标复核：等待异步步骤后重新读取活动设置，避免期间
// 切到非 chat relay 目标仍继续 /plan 或合并 chat 请求级注入键。
function antitruncTargetStillGateway(data) {
    if (!isPlanBound() || !isAntitruncChatMode()) return false;
    const settings = freshChatSettings();
    if (!settings) return false;
    const target = {
        chat_completion_source: settings.chat_completion_source,
        custom_url: typeof data.custom_url === 'string' ? data.custom_url : settings.custom_url,
    };
    return L.isGatewayCustomTarget(target);
}

// U7：规划模型只取 B3 模型选择写入的 chatCompletionSettings.custom_model。
// 不再回退 generate_data.model（生成请求里的模型可能来自其它源/旧设置，
// 拿它做 /plan 会绕过用户确认的模型选择）。未选择时 B2 生成按钮禁用。
function currentPlanModel() {
    const settings = freshChatSettings();
    if (settings && typeof settings.custom_model === 'string' && settings.custom_model.length > 0) {
        return settings.custom_model;
    }
    return null;
}

// 预设名 + 预设内容。名称仍取 getSelectedPresetName()；内容优先取 ST 当前
// 活动设置 ctx.chatCompletionSettings（ST 1.17.0 openai.js:4638/4654 的
// oai_settings，含 prompts / prompt_order）。getCompletionPresetByName 返回的是
// 已保存副本（preset-manager.js）：用户编辑条目或开关但未点“更新预设”时，
// 活动设置已变而副本未变，指纹与条目必须跟活动设置走。活动设置形态不符才
// 回退保存副本。
function readSelectedPreset() {
    if (!ctx || typeof ctx.getPresetManager !== 'function') return null;
    let manager = null;
    try {
        manager = ctx.getPresetManager('openai');
    } catch {
        return null;
    }
    if (!manager || typeof manager.getSelectedPresetName !== 'function') {
        return null;
    }
    let name = null;
    try {
        name = manager.getSelectedPresetName();
    } catch {
        return null;
    }
    if (typeof name !== 'string' || name.length === 0) return null;

    const active = freshChatSettings();
    if (active && Array.isArray(active.prompts) && Array.isArray(active.prompt_order)) {
        return { name, presetJson: active };
    }

    // 活动设置形态不符（或尚未加载）：回退已保存的预设副本。
    if (typeof manager.getCompletionPresetByName !== 'function') return null;
    let presetJson = null;
    try {
        presetJson = manager.getCompletionPresetByName(name);
    } catch {
        presetJson = null;
    }
    if (!isPlainObj(presetJson)) return null;
    return { name, presetJson };
}

function readSectionsCache() {
    const root = ctx && isPlainObj(ctx.extensionSettings) ? ctx.extensionSettings : null;
    if (!root) return null;
    const ns = root[L.ANTITRUNC_CACHE_NAMESPACE];
    return isPlainObj(ns) && isPlainObj(ns.sectionsCache) ? ns.sectionsCache : null;
}

function ensureSectionsCache() {
    const root = ctx && isPlainObj(ctx.extensionSettings) ? ctx.extensionSettings : null;
    if (!root) return null;
    let ns = root[L.ANTITRUNC_CACHE_NAMESPACE];
    if (!isPlainObj(ns)) {
        ns = {};
        root[L.ANTITRUNC_CACHE_NAMESPACE] = ns;
    }
    if (!isPlainObj(ns.sectionsCache)) {
        ns.sectionsCache = {};
    }
    return ns.sectionsCache;
}

// W9/W10：退出登录或登录失效清理后，若 Custom 源仍指向网关（或清理未确认），
// 清空 Custom URL/model，避免 ST deleteSecret 重新激活的用户自有 key继续发往
// 网关、或残留的网关 key 被发往第三方端点。不猜测/恢复旧 URL；用户重新选择
// 模型即可。force=true 用于 Custom 清理失败（任何 Custom URL 都清空）。
let customUrlClearInFlight = null;

// 只按 hostname 判断是否网关数据面（忽略协议/端口/路径/查询/userinfo）：
// 清理阶段宁可多清一次，也不能把「看起来不是网关」的变体留在原地。
function isGatewayDataHostUrl(value) {
    if (typeof value !== 'string' || value.length === 0) return false;
    let parsed;
    try {
        parsed = new URL(value);
    } catch {
        return false;
    }
    return parsed.hostname.replace(/\.$/, '') === L.GATEWAY_DATA_HOST;
}

async function clearCustomUrlAfterLoginClear(force) {
    if (customUrlClearInFlight) return customUrlClearInFlight;
    const run = (async () => {
        const settings = freshChatSettings();
        if (!settings) return false;
        const forceClear = force === true;
        const url = settings.custom_url;
        const nonString = typeof url !== 'string';
        if (forceClear) {
            if (!nonString && url.length === 0
                && typeof settings.custom_model === 'string'
                && settings.custom_model.length === 0) {
                return false;
            }
        } else {
            if (nonString) {
                // 非字符串 URL 无法证明安全（ST 会在请求时 stringify）。
            } else if (!isGatewayDataHostUrl(url) && !L.isPluginRelayCustomUrl(url)) {
                // 固定回环 relay URL 与网关数据面同属插件写入目标；其他地址
                // （用户第三方 URL）保留。服务端 logout/失效清理已清掉磁盘上
                // 的 relay URL/凭据，浏览器内存必须同步清空，避免后续保存写回
                // 无凭据的 relay URL。
                return false;
            }
        }
        settings.custom_url = '';
        settings.custom_model = '';
        const saved = await persistSettings();
        state.settingsSaveUncertain = saved.uncertain === true;
        syncNativeCustomDisplay('', '');
        if (!saved.ok || saved.uncertain) {
            agToast('warning', '已退出登录，但清空 Custom URL/模型未确认落盘；请检查设置后再生成。');
        }
        return saved.ok === true && saved.uncertain !== true;
    })();
    customUrlClearInFlight = run;
    try {
        return await run;
    } finally {
        if (customUrlClearInFlight === run) customUrlClearInFlight = null;
    }
}

// 唯一持久化键：sectionsCache[存放键] = {sections, layers, identifiers,
// presetName, lastUsedAt}（存放键通常是结构层指纹，被多个预设共用时带预设名；
// 明文、非敏感；凭据与 key 绝不进 extensionSettings）。
// 每预设 ≤3 条、全局 ≤20 条由 logic 在写入时按 lastUsedAt LRU 淘汰。
function saveCacheEntry(structuralKey, entry, presetName) {
    const cache = ensureSectionsCache();
    if (!cache) return false;
    const written = L.writeAntitruncCacheEntry(cache, structuralKey, {
        sections: entry.sections,
        layers: entry.layers,
        identifiers: entry.identifiers,
        presetName: typeof presetName === 'string' ? presetName : undefined,
        lastUsedAt: Date.now(),
    });
    if (written && typeof ctx.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    }
    return written;
}

function touchCacheEntry(cache, structuralKey) {
    if (!cache) return;
    if (L.touchAntitruncCacheEntry(cache, structuralKey, Date.now())
        && typeof ctx.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    }
}

// 重新读取当前预设，确认条目序列未变，并用给定 layers 计算结构层指纹，用于
// 缓存命中后的竞态复核（评审 H）：读取/等待期间预设可能已变。序列变了
// （新增、删除、排序）直接算不符，不再算指纹。
async function currentPresetStructuralFingerprint(expectedName, identifiers, layers) {
    const current = readSelectedPreset();
    if (!current || current.name !== expectedName) return null;
    const entries = L.presetEntries(current.presetJson);
    if (entries.length === 0) return null;
    if (!L.sameAntitruncEntrySequence(identifiers, entries)) return null;
    return L.structuralFingerprint(entries, layers);
}

function agToast(kind, message) {
    const toastr = window.toastr;
    if (toastr && typeof toastr[kind] === 'function') {
        // 显式转义：toastr 是 HTML sink，不依赖 ST 全局 escapeHtml 设置。
        toastr[kind](message, 'Apercus Gateway', { escapeHtml: true });
    }
}

function antitruncToast(kind, message) {
    if (window.toastr && typeof window.toastr[kind] === 'function') {
        agToast(kind, message);
        return;
    }
    if (kind === 'warning' || kind === 'error') {
        showAntitruncNote(message);
    }
}

function showAntitruncNote(message) {
    if (!els || !els.antitruncNote) return;
    els.antitruncNote.textContent = message;
    els.antitruncNote.hidden = false;
}

function hideAntitruncNote() {
    if (els && els.antitruncNote) els.antitruncNote.hidden = true;
}

function antitruncStateClass(panelState) {
    switch (panelState) {
        case L.ANTITRUNC_STATE.VALID: return 'ag-antitrunc-state-valid';
        case L.ANTITRUNC_STATE.STALE: return 'ag-antitrunc-state-stale';
        case L.ANTITRUNC_STATE.FAILED: return 'ag-antitrunc-state-failed';
        case L.ANTITRUNC_STATE.GUARDED: return 'ag-antitrunc-state-guard';
        default: return 'ag-antitrunc-state-empty';
    }
}

function renderAntitrunc() {
    if (!els || !els.antitruncButton) return;
    const bound = isPlanBound();
    const chatMode = isAntitruncChatMode();
    const available = bound && chatMode;
    if (!available && antitrunc.enabled) {
        antitrunc.enabled = false;
        antitrunc.suggestedMaxTokens = null;
    }
    const panelState = L.antitruncPanelState({
        cacheHit: antitrunc.cacheHit,
        fingerprintExpired: antitrunc.fingerprintExpired,
        generationFailed: antitrunc.generationFailed,
        guardBlocked: antitrunc.enabled && antitrunc.guardBlocked,
        guardReason: antitrunc.guardReason,
    });
    const model = currentPlanModel();

    els.antitruncToggle.checked = antitrunc.enabled;
    els.antitruncToggle.disabled = antitrunc.generating || !available;
    els.antitruncState.textContent = `${panelState.state}：${panelState.message}`;
    els.antitruncState.className = `ag-antitrunc-state ${antitruncStateClass(panelState.state)}`;
    // 生成期间按钮变成「取消生成」：/plan 不设超时，用户要能主动中断等待。
    els.antitruncButton.disabled = antitrunc.generating
        ? false
        : (!antitrunc.enabled || !bound || model === null);
    els.antitruncButton.textContent = antitrunc.generating
        ? '取消生成'
        : (antitrunc.fingerprintExpired || antitrunc.generationFailed
            ? '重新生成节名单'
            : '生成节名单');
    els.antitruncCost.textContent = L.ANTITRUNC_COST_HINT
        + (!chatMode
            ? '（当前不是 chat 网关模式，防截断分节不可用。）'
            : (model ? `（模型：${model}）` : '（未选择模型，按钮不可用。）'));

    if (antitrunc.suggestedMaxTokens !== null) {
        els.antitruncSuggest.hidden = false;
        els.antitruncSuggest.disabled = !available;
        els.antitruncSuggest.textContent = `应用建议值 max_tokens=${antitrunc.suggestedMaxTokens}`;
    } else {
        els.antitruncSuggest.hidden = true;
    }

    clear(els.antitruncSections);
    if (!Array.isArray(antitrunc.sections) || antitrunc.sections.length === 0) {
        els.antitruncSections.append(h('span', 'ag-note', '（未生成）'));
    } else {
        for (const section of antitrunc.sections) {
            els.antitruncSections.append(h('span', 'ag-chip ag-chip-section', section));
        }
    }
}

function resetAntitruncView() {
    // 作废任何在途评估的结果：调用方已明确要回到“未生成”态。
    evaluateSeq += 1;
    antitrunc.presetName = null;
    antitrunc.sections = null;
    antitrunc.layers = null;
    antitrunc.structuralFingerprint = null;
    antitrunc.sectionsKey = null;
    antitrunc.cacheHit = false;
    antitrunc.fingerprintExpired = false;
    antitrunc.generationFailed = false;
    antitrunc.suggestedMaxTokens = null;
    renderAntitrunc();
}

// 缓存条目展示：结构指纹与存放键一致 → 有效；否则（竞态/结构变动）展示已有
// 名单但标“过期”，注入暂停（评审 H）。
function applyAntitruncView(name, cached, structural, expired) {
    antitrunc.presetName = name;
    antitrunc.sections = cached.sections.slice();
    antitrunc.layers = { ...cached.layers };
    antitrunc.structuralFingerprint = structural;
    antitrunc.sectionsKey = cached.key;
    antitrunc.cacheHit = !expired;
    antitrunc.fingerprintExpired = expired;
    antitrunc.generationFailed = false;
    antitrunc.suggestedMaxTokens = null;
    renderAntitrunc();
}

// 惰性评估：读取当前预设 → 用缓存条目自己的 layers 对当前条目算结构层指纹
// → 与它存放时的键精确比对（命中即有效，找不到即过期；用户把条目改回去会
// 重新命中）。预设变化不调模型；任何异常只影响提醒，不打断生成。另有
// in-flight 闸：同一时刻只跑一次评估。
async function evaluateAntitrunc() {
    if (!antitrunc.supported || !els) return;
    if (!isAntitruncChatMode()) {
        if (antitrunc.enabled) {
            antitrunc.enabled = false;
            antitrunc.suggestedMaxTokens = null;
        }
        renderAntitrunc();
        return;
    }
    if (antitrunc.generating) return;
    if (antitrunc.evaluating) {
        antitrunc.evaluatePending = true;
        return;
    }
    antitrunc.evaluating = true;
    const seq = ++evaluateSeq;
    try {
        const preset = readSelectedPreset();
        if (!preset) {
            resetAntitruncView();
            return;
        }
        const entries = L.presetEntries(preset.presetJson);
        if (entries.length === 0) {
            // 预设结构无法读取：不猜测、不生成。
            resetAntitruncView();
            return;
        }
        const cache = readSectionsCache();
        const cached = await L.findAntitruncCacheEntry(cache, preset.name, entries);
        if (seq !== evaluateSeq) return;
        if (cached) {
            // 命中后复核：读取/等待期间预设可能已变（评审 H）。
            const freshStructural = await currentPresetStructuralFingerprint(
                preset.name, cached.identifiers, cached.layers,
            );
            if (seq !== evaluateSeq) return;
            if (freshStructural !== cached.key) {
                applyAntitruncView(preset.name, cached, freshStructural, true);
                return;
            }
            touchCacheEntry(cache, cached.cacheKey);
            applyAntitruncView(preset.name, cached, cached.key, false);
            return;
        }
        if (antitrunc.presetName === preset.name && Array.isArray(antitrunc.sections)) {
            // 同一预设下没有精确命中的条目：按过期处理，注入暂停。
            antitrunc.cacheHit = false;
            antitrunc.fingerprintExpired = true;
            renderAntitrunc();
            return;
        }
        resetAntitruncView();
    } catch {
        // 评估失败不影响生成。
    } finally {
        antitrunc.evaluating = false;
        if (antitrunc.evaluatePending) {
            antitrunc.evaluatePending = false;
            void evaluateAntitrunc();
        }
    }
}

function onAntitruncToggleChange() {
    antitrunc.enabled = !!(els && els.antitruncToggle && els.antitruncToggle.checked);
    if (antitrunc.enabled && !isAntitruncChatMode()) {
        antitrunc.enabled = false;
        antitrunc.suggestedMaxTokens = null;
        renderAntitrunc();
        return;
    }
    if (!antitrunc.enabled) {
        hideAntitruncNote();
        antitrunc.suggestedMaxTokens = null;
    } else {
        void evaluateAntitrunc();
    }
    renderAntitrunc();
}

// F11：预设切换 / 生成设置就绪时，若活动 custom_url 已指向非网关域而插件仍
// 可能持有 Custom key（本地记录 true 或未知），调服务端按信封归属清理插件
// 自有 api_key_custom 条目；用户自有值由服务端按值排除。清理是幂等的，服务端
// 在无绑定/未授权时也返回 200。同 URL 短窗节流只用于非阻塞 PRESET_CHANGED
// 提示路径的事件去重（I2：窗口 5 秒，且任何“key 可能被重写”的会话点都重置
// 节流，不复用旧窗口）。J2：阻塞型清理（CHAT_COMPLETION_SETTINGS_READY 与
// OAI_PRESET_CHANGED_BEFORE）不做节流——另一标签可能在窗口内重写 key，跳过
// 清理会让 ST 生成继续使用本插件的旧 key；服务端幂等，重复请求无副作用。
// G3：CHAT_COMPLETION_SETTINGS_READY 的调用方（ST）会 await 监听器返回值，
// 因此该路径必须返回清理 Promise；不能取消生成，但必须等清理完成再发请求。
const CUSTOM_CLEANUP_MIN_INTERVAL_MS = 5 * 1000;

// I2：apply 成功、logout 成功、授权世代切换（approved/refresh 在 UI 侧的表现）
// 都会让“插件可能又持有 Custom key”，旧的同 URL 节流窗口不得跨这些点复用。
function resetCustomCleanupThrottle() {
    antitrunc.cleanupAttemptUrl = null;
    antitrunc.cleanupAttemptAt = 0;
}

// I1：custom_url 非字符串（数组/对象/数字等）时也按原值取用，交给
// isNonGatewayCustomUrl 判定（无法证明是网关即触发幂等清理）。
function resolveCleanupUrl(generateData) {
    if (isPlainObj(generateData)) {
        const value = generateData.custom_url;
        if (value !== undefined && value !== null && value !== '') return value;
    }
    const settings = freshChatSettings();
    if (!settings) return '';
    const value = settings.custom_url;
    return value === undefined || value === null ? '' : value;
}

// 当前 Custom URL 是固定 relay 目标，但已加载的授权状态确认中继运行时未监听
// （启动失败/端口占用等）：该目标已失效，生成前必须清理残留凭据。不能用
// eligibility 过滤后的 relay.faces 推断运行时失败（例如存在非插件 Custom 条目
// 时 faces 也会被清空，但活跃 relay 凭据仍然有效）。
function relayTargetUnavailable(url) {
    const face = L.faceForRelayBaseUrl(url);
    if (!face) return false;
    const status = state.status;
    if (!status || status.ok !== true || !L.isAuthorized(status)) return false;
    const relay = status.value ? status.value.relay : null;
    if (!relay || typeof relay.listening !== 'boolean') return false;
    return relay.listening === false;
}

// 返回 Promise：所有早退路径返回已 resolve 的 Promise；实际清理等待
// /release-custom-key 完成（包含 read_failed/残留失败分支），绝不在事件
// 监听器里 fire-and-forget 后让 ST 抢先发请求。Promise 解析为
// {cleared:true} 或 {cleared:false}（早退/失败），供调用方如实提示。
// options.force（I3）：跳过 URL 闸与节流，用于 /apply-model 返回后确认接入已
// 取消时的“本次已写 key 必须回收”路径（此时 URL 可能仍是网关 base）。
// options.throttle（J2）：仅非阻塞 PRESET_CHANGED 提示路径使用 5 秒同 URL
// 节流；阻塞路径（SETTINGS_READY / PRESET_CHANGED_BEFORE）必须始终请求。
function cleanupCustomKey(generateData, options) {
    if (!els) return Promise.resolve();
    const force = isPlainObj(options) && options.force === true;
    const throttle = isPlainObj(options) && options.throttle === true;
    const pendingOnly = isPlainObj(options) && options.pendingOnly === true;
    const attemptId = isPlainObj(options) && typeof options.attemptId === 'string'
        && /^[A-Za-z0-9_-]{1,128}$/.test(options.attemptId)
        ? options.attemptId
        : null;
    // H2：不按本地 customKeyPresent 快速短路——该标记是单标签页展示缓存，
    // 另一标签页写入插件 key 后本页的 false 会漏清。非网关 URL 时始终请求
    // 服务端（幂等、按信封归属）。插件 relay URL 仅在中继面已由 /status 确认
    // 不可用（例如端口占用导致启动失败）时按失效目标清理，避免把残留凭据发往
    // 未受插件控制的回环端口；正常活跃 relay 目标保留。
    const url = resolveCleanupUrl(generateData);
    if (!force && !L.isNonGatewayCustomUrl(url) && !relayTargetUnavailable(url)) {
        return Promise.resolve();
    }
    const requestKey = `${attemptId || ''}${pendingOnly ? ':pending' : ''}`;
    if (antitrunc.cleanupInFlight && antitrunc.cleanupPromise) {
        if (antitrunc.cleanupRequestKey === requestKey) return antitrunc.cleanupPromise;
        // 不同 attempt_id 不能复用旧请求结果（旧请求可能未带令牌或属于另一接入），
        // 等它落定后再发本次清理，避免丢失同目标防误删栅栏。
        return antitrunc.cleanupPromise.catch(() => {}).then(() => cleanupCustomKey(generateData, options));
    }
    const now = Date.now();
    if (!force && throttle && url === antitrunc.cleanupAttemptUrl
        && now - antitrunc.cleanupAttemptAt < CUSTOM_CLEANUP_MIN_INTERVAL_MS) {
        return Promise.resolve();
    }
    if (throttle) {
        antitrunc.cleanupAttemptUrl = url;
        antitrunc.cleanupAttemptAt = now;
    }
    antitrunc.cleanupInFlight = true;
    antitrunc.cleanupRequestKey = requestKey;
    let requestBody = '{}';
    if (attemptId || pendingOnly) {
        const body = {};
        if (attemptId) {
            body.attempt_id = attemptId;
            if (relayAttemptGenerations.has(attemptId)) {
                body.auth_generation = relayAttemptGenerations.get(attemptId);
            }
        }
        if (pendingOnly) body.pending_only = true;
        requestBody = JSON.stringify(body);
    }
    const settingsStart = captureSettingsSnapshotStart();
    const pending = request('/release-custom-key', { method: 'POST', body: requestBody })
        .then((result) => {
            const payload = result.ok && isPlainObj(result.json) ? result.json : null;
            if (result.ok && payload && payload.cleared === true) {
                const wasPendingOnly = payload.pending_only === true;
                if (wasPendingOnly) {
                    agToast('info', '已取消本次待激活接入（pending），未删除当前凭据。');
                } else {
                    antitrunc.customKeyPresent = false;
                    agToast('info', '已清理插件写入酒馆 Custom 源的本插件 key（用户自有 key 未触碰）。');
                }
                const outcome = { cleared: true };
                if (wasPendingOnly) outcome.pendingOnly = true;
                if (typeof payload.url_cleared === 'boolean') {
                    outcome.urlCleared = payload.url_cleared;
                }
                if (typeof payload.current_custom_url === 'string') {
                    outcome.currentCustomUrl = payload.current_custom_url;
                }
                if (typeof payload.current_custom_model === 'string') {
                    outcome.currentCustomModel = payload.current_custom_model;
                }
                Object.defineProperty(outcome, 'settingsStart', {
                    value: settingsStart,
                    enumerable: false,
                });
                return outcome;
            }
            if (result.ok && payload && payload.reason === 'superseded') {
                // 同目标已有更新的接入完成/进行：保留其凭据与映射，不做清理。
                return { cleared: false, reason: 'superseded', skipped: true };
            }
            if (result.ok && payload && payload.reason === 'read_failed') {
                // G8：服务端读取信信封失败，归属未知；保持 null 让后续事件重试。
                antitrunc.customKeyPresent = null;
                agToast('warning', '插件 Custom key 清理未能确认归属（读取绑定失败）：将在后续事件重试，或请退出登录清理。');
                return { cleared: false, reason: 'read_failed' };
            }
            if (result.ok && payload && payload.cleared === false) {
                if (pendingOnly) {
                    const reason = typeof payload.reason === 'string'
                        ? payload.reason
                        : 'residual';
                    if (reason === 'not_pending') {
                        // pending 已不存在：视同无需清理，避免调用方误退回完整清理。
                        return { cleared: false, reason, skipped: true };
                    }
                    return { cleared: false, reason };
                }
                agToast('warning', '插件 Custom key 未能清理干净：请到酒馆密钥设置检查，或退出登录重试。');
                return { cleared: false, reason: 'residual' };
            }
            if (!pendingOnly) {
                agToast('warning', `插件 Custom key 清理请求失败：${describeError(result, '服务端未确认清理')}。请退出登录后重试。`);
            }
            return { cleared: false };
        })
        .catch(() => {
            // 清理失败不影响生成/预设切换；保留 customKeyPresent 供重试。
            return { cleared: false };
        })
        .finally(() => {
            antitrunc.cleanupInFlight = false;
            antitrunc.cleanupPromise = null;
            antitrunc.cleanupRequestKey = null;
        });
    antitrunc.cleanupPromise = pending;
    return pending;
}

function maybeCleanupCustomKey() {
    try {
        // J2：只有这条非阻塞提示路径保留同 URL 短窗节流。
        void cleanupCustomKey(undefined, { throttle: true });
    } catch {
        // 附加清理绝不打断预设切换。
    }
}

// H1：OAI_PRESET_CHANGED_BEFORE 在 ST 应用预设差异/触发
// #chat_completion_source change（其处理器会 reconnect/status，早于
// PRESET_CHANGED 读取 api_key_custom）之前发出。ST 1.17.0 的
// eventSource.emit 会 await 监听器返回值，openai.js 在该 Promise 的 finally
// 里才应用设置；因此这里返回清理 Promise 即可让 /release-custom-key 先完成，
// 再让酒馆自动重连/状态请求看到已清理的 Custom key。功能缺失时返回 undefined。
// 不依赖页面 customKeyPresent 标记（H2）：即将应用的 URL 非网关即请求幂等清理。
function presetCarriesCustomUrl(payload) {
    if (!isPlainObj(payload) || !isPlainObj(payload.preset)) return false;
    if (!Object.hasOwn(payload.preset, 'custom_url')) return false;
    // bind_preset_to_connection 关闭时 ST 不应用连接字段，URL 仍归本次流程。
    if (isPlainObj(payload.settings) && payload.settings.bind_preset_to_connection === false) {
        return false;
    }
    return true;
}

function onPresetChangedBefore(payload) {
    try {
        if (isPlainObj(payload) && typeof payload.apiId === 'string'
            && payload.apiId !== 'openai') {
            return undefined;
        }
        // W8b：预设切换从“即将应用”起就作废接入推导；若预设不拥有 URL，
        // 取消/失败时可以恢复本次流程写入前的设置。
        presetChangeSeq += 1;
        presetOwnsCustomUrl = presetCarriesCustomUrl(payload);
        const current = freshChatSettings();
        const currentUrl = current && typeof current.custom_url === 'string'
            ? current.custom_url
            : '';
        const upcoming = L.pendingPresetCustomUrl(payload, currentUrl);
        const currentIsRelay = L.isPluginRelayCustomUrl(currentUrl);
        if (L.isNonGatewayCustomUrl(upcoming)) {
            // 保存的 URL 仍是旧 relay 目标、预设即将切到第三方 URL：无条件撤销
            // 映射并清理插件条目，不能等保存 URL 变成第三方后才清理。
            return cleanupCustomKey({ custom_url: upcoming }, { force: currentIsRelay });
        }
        if (L.isPluginRelayCustomUrl(upcoming) && upcoming !== currentUrl) {
            // 从网关 chat 目标或另一个 relay 面切到不同 relay 目标：离开旧目标
            // 即撤销映射并清理旧凭据，不能把 chat 网关 key 留在 Custom 源里。
            return cleanupCustomKey({ custom_url: upcoming }, { force: true });
        }
        if (currentIsRelay && upcoming !== currentUrl) {
            // relay 目标切到网关 base 或另一个 relay 目标：离开旧目标即撤销。
            return cleanupCustomKey({ custom_url: upcoming }, { force: true });
        }
        return undefined;
    } catch {
        // 清理绝不能打断预设切换。
        return undefined;
    }
}

function onPresetChanged(payload) {
    try {
        if (!isPlainObj(payload) || payload.apiId !== 'openai') return;
        // F11：切到第三方 Custom URL 时清理插件自有 key（异步、幂等）。
        maybeCleanupCustomKey();
        // 作废在途评估：预设内容/选择已变，旧结果不得再落面板。
        evaluateSeq += 1;
        // W8：预设已应用；接入流程的旧快照不再代表当前配置。
        presetChangeSeq += 1;
        presetOwnsCustomUrl = presetCarriesCustomUrl(payload);
        antitrunc.suggestedMaxTokens = null;
        antitrunc.floorToastValue = null;
        if (typeof payload.name === 'string' && payload.name.length > 0
            && antitrunc.presetName !== null && payload.name !== antitrunc.presetName) {
            resetAntitruncView();
        }
        void evaluateAntitrunc();
    } catch {
        // 提醒失败不影响预设切换。
    }
}

function observeCompletionSettings(generateData) {
    try {
        if (contextObserver) contextObserver.onSettingsReady(generateData);
    } catch {
        // Observation must never affect ST's generation flow.
    }
}

function onChatCompletionSettingsReady(generateData) {
    try {
        // F11/G3：活动 custom_url 落到第三方域时清理插件自有 Custom key。ST 会
        // await 监听器返回值，所以这里把清理 Promise 返回给 ST：清理未完成前
        // 不得发出生成请求；清理失败只 toast，不取消生成。
        const cleanup = cleanupCustomKey(generateData);
        // 开关关闭/功能不支持时不进入注入流程，但插件旧键清理仍必须执行（评审 B）。
        cleanStaleAntitruncBody(generateData);
        if (!antitrunc.supported || !antitrunc.enabled) {
            observeCompletionSettings(generateData);
            return cleanup;
        }
        // ST 的 emit 会 await 监听器返回值：返回 Promise 保证合并结果先于请求发出。
        // 任何注入异常都必须吞掉，绝不能打断原生成流程。
        const injection = Promise.resolve(injectAntitrunc(generateData)).catch(() => undefined);
        return Promise.all([cleanup, injection]).then(() => {
            observeCompletionSettings(generateData);
            return undefined;
        });
    } catch {
        // 注入是附加能力：任何异常都不允许打断原生成流程。
        return undefined;
    }
}

function clipReason(reason) {
    const text = typeof reason === 'string' && reason.length > 0 ? reason : '未知原因';
    return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

async function requestPlan(model, prompt, signal) {
    const result = await request('/plan', {
        method: 'POST',
        body: JSON.stringify({ model, prompt }),
        // 不设超时（契约 v0.5）：超时/网络错误/5xx 都直接报错，由用户手动重试。
        // signal 只用于用户点「取消生成」，不是超时。
        timeoutMs: Infinity,
        signal,
    });
    if (!result.ok) {
        // W10b：/plan 的 409 not_connected 可能是数据面 401 触发的登录失效；
        // 立即刷新状态，让 W9/W10 的 Custom URL 清理在本次失败后执行，而不是
        // 等到下一次周期状态刷新。
        if (isLoginInvalidResult(result)) {
            // 先强制清空 Custom URL，再刷新状态：即使 /status 慢/失败，也不能
            // 让可能残留的 key 继续发往网关或第三方端点。
            await clearCustomUrlAfterLoginClear(true);
            reportLoginInvalid((message) => antitruncToast('warning', message));
        }
        return { ok: false, text: '', summary: describeError(result, '分节规划请求失败') };
    }
    if (!isPlainObj(result.json) || typeof result.json.text !== 'string') {
        return { ok: false, text: '', summary: 'plan 响应不是 {text} 形态' };
    }
    return { ok: true, text: result.json.text, summary: null };
}

function markGenerationFailed(message) {
    antitrunc.generationFailed = true;
    antitrunc.cacheHit = false;
    antitrunc.fingerprintExpired = false;
    renderAntitrunc();
    antitruncToast('error', message);
}

async function generateSections() {
    if (!antitrunc.supported || antitrunc.generating) return;
    if (!antitrunc.enabled) return;
    if (!isPlanBound()) {
        antitruncToast('warning', '尚未连接 Apercus 网关，无法生成节名单。');
        return;
    }
    if (!isAntitruncChatMode()) {
        antitruncToast('warning', '当前不是 chat 网关模式，无法生成节名单。');
        return;
    }
    const preset = readSelectedPreset();
    if (!preset) {
        antitruncToast('warning', '未读取到选中的 OpenAI 预设。');
        return;
    }
    const model = currentPlanModel();
    if (model === null) {
        antitruncToast('warning', '尚未选择模型：请先在模型列表确认一个 chat 模型（不再回退生成请求里的模型）。');
        return;
    }
    const entries = L.presetEntries(preset.presetJson);
    if (entries.length === 0) {
        markGenerationFailed('预设结构无法读取（prompts / prompt_order 形态不符），未生成节名单。');
        return;
    }

    antitrunc.generating = true;
    antitrunc.generationStartedAt = Date.now();
    // 这次 /plan 的中止开关：用户点「取消生成」时 abort。取消后面板要回到生成前
    // 的样子，所以这里不清 generationFailed（成功时由各成功分支清）。
    const controller = new AbortController();
    antitrunc.generationController = controller;
    // 作废在途评估：手动生成的结果优先，避免旧评估回写覆盖。
    evaluateSeq += 1;
    hideAntitruncNote();
    renderAntitrunc();
    try {
        // 缓存命中（用条目自己的 layers 算出的结构层指纹＝存放键）且复核仍匹配
        // → 不重复调用。
        const cache = readSectionsCache();
        const cached = await L.findAntitruncCacheEntry(cache, preset.name, entries);
        // 用户已取消：之后每个 await 之后、任何副作用（写缓存、改面板、弹提示）
        // 之前都重查一次，迟到的结果一律丢弃。
        if (controller.signal.aborted) return;
        if (!isPlanBound() || !isAntitruncChatMode()) {
            antitruncToast('warning', '当前不是 chat 网关模式，已停止生成节名单。');
            return;
        }
        if (cached) {
            const freshStructural = await currentPresetStructuralFingerprint(
                preset.name, cached.identifiers, cached.layers,
            );
            if (controller.signal.aborted) return;
            if (!isPlanBound() || !isAntitruncChatMode()) {
                antitruncToast('warning', '当前不是 chat 网关模式，已停止生成节名单。');
                return;
            }
            if (freshStructural === cached.key) {
                touchCacheEntry(cache, cached.cacheKey);
                applyAntitruncView(preset.name, cached, cached.key, false);
                antitruncToast('info', `已使用缓存节名单：${cached.sections.join('、')}`);
                return;
            }
            // 缓存命中竞态：读取后预设已变，不能拿旧条目继续生成（评审 H）。
            applyAntitruncView(preset.name, cached, freshStructural, true);
            antitruncToast('warning', '预设已变动，请重新生成节名单。');
            return;
        }

        // 一次 /plan：同时出节名单与分层；格式不对直接报错，不自动重问。
        const input = L.buildPlanPrompt(preset.presetJson, entries);
        if (controller.signal.aborted) return;
        const attempt = await requestPlan(model, input.prompt, controller.signal);
        // 用户已取消：迟到的结果（成功或失败）一律丢弃，面板保持取消后的样子。
        if (controller.signal.aborted) return;
        if (!isPlanBound() || !isAntitruncChatMode()) {
            antitruncToast('warning', '当前不是 chat 网关模式，已停止生成节名单。');
            return;
        }
        if (!attempt.ok) {
            markGenerationFailed(`生成失败：${clipReason(attempt.summary)}。`);
            return;
        }
        const parsed = L.parsePlan(attempt.text, entries, { truncatedIndexes: input.truncatedIndexes });
        if (!parsed.ok) {
            markGenerationFailed(`生成失败：${clipReason(parsed.reason)}。`);
            return;
        }
        // 出题时的条目序列随 layers 一起记进缓存，查找时逐项比对。
        const identifiers = L.antitruncEntryIdentifiers(entries);
        const structural = await L.structuralFingerprint(entries, parsed.layers);
        if (controller.signal.aborted) return;
        if (!isPlanBound() || !isAntitruncChatMode()) {
            antitruncToast('warning', '当前不是 chat 网关模式，已停止生成节名单。');
            return;
        }
        if (!structural || identifiers === null) {
            markGenerationFailed('无法计算结构指纹或条目序列，未生成节名单。');
            return;
        }

        // 生成期间预设可能被切换，或条目序列变了（新增、删除、排序）：结果按
        // 发起时的条目保存，但不要把旧名单盖到新条目的运行态上——位置漂移后
        // parsed.layers 对不上号，结构层指纹却可能不变。
        const current = readSelectedPreset();
        let switched = current === null || current.name !== preset.name;
        if (!switched) {
            const currentEntries = L.presetEntries(current.presetJson);
            switched = currentEntries.length === 0
                || !L.sameAntitruncEntrySequence(identifiers, currentEntries)
                || (await L.structuralFingerprint(currentEntries, parsed.layers)) !== structural;
        }
        // 写缓存是副作用：排在最后一个 await 与取消检查之后。
        if (controller.signal.aborted) return;
        if (!isPlanBound() || !isAntitruncChatMode()) {
            antitruncToast('warning', '当前不是 chat 网关模式，已停止生成节名单。');
            return;
        }
        saveCacheEntry(structural, {
            sections: parsed.sections,
            layers: parsed.layers,
            identifiers,
        }, preset.name);

        antitrunc.generationFailed = false;
        if (switched) {
            antitrunc.refreshAfterGeneration = true;
            antitruncToast('info', '规划已完成，但预设已变动（被切换，或条目有新增、删除、排序）：结果已按发起时的预设保存，请重新生成节名单。');
            return;
        }

        antitrunc.presetName = preset.name;
        antitrunc.sections = parsed.sections.slice();
        antitrunc.layers = parsed.layers;
        antitrunc.structuralFingerprint = structural;
        antitrunc.sectionsKey = structural;
        antitrunc.cacheHit = true;
        antitrunc.fingerprintExpired = false;
        antitrunc.suggestedMaxTokens = null;
        antitruncToast('success', `已生成节名单：${parsed.sections.join('、')}`);
    } catch {
        if (controller.signal.aborted) return;
        markGenerationFailed('生成失败：内部错误。');
    } finally {
        // 取消后用户可能已经重新点了「生成」：旧这一次结束时不能再动新一次的状态。
        if (antitrunc.generationController === controller) {
            antitrunc.generationController = null;
            antitrunc.generating = false;
            renderAntitrunc();
            if (antitrunc.refreshAfterGeneration) {
                antitrunc.refreshAfterGeneration = false;
                void evaluateAntitrunc();
            }
        }
    }
}

// 生成开始后这么久之内的「取消生成」点击不响应（防双击）。
const ANTITRUNC_CANCEL_GRACE_MS = 500;

// 用户主动取消生成：只中断界面这边对 /plan 的等待；插件服务端那次上游调用会
// 自己跑完并丢弃结果。名单、过期、失败这些状态在生成期间不变，面板即回到生成
// 前的样子；不写缓存，也不弹错误。
function cancelGeneration() {
    const controller = antitrunc.generationController;
    if (!antitrunc.generating || !controller) return;
    // 防双击：按钮在生成开始时同步变成「取消生成」，紧接着的第二次点击不是想
    // 取消（/plan 没有超时，白取消一次还要重新排队）。开始后这一小段时间内的
    // 点击忽略。
    if (Date.now() - antitrunc.generationStartedAt < ANTITRUNC_CANCEL_GRACE_MS) return;
    controller.abort();
    antitrunc.generating = false;
    renderAntitrunc();
    showAntitruncNote('已取消生成。');
}

function applySuggestedMaxTokens() {
    if (!isAntitruncChatMode()) return;
    const value = antitrunc.suggestedMaxTokens;
    if (!Number.isInteger(value)) return;
    const settings = freshChatSettings();
    if (!settings || typeof settings.openai_max_tokens !== 'number') {
        antitruncToast('warning', '无法应用建议值：未找到可写的 max_tokens 设置项。');
        return;
    }
    // U3：应用前计算可用提示预算；floor >= 预算（含预算未知时的非法值）不写，
    // 避免把提示预算压成负数。预算未知（null）保持旧行为允许写入。
    const budget = readContextLimit();
    if (!L.maxTokensFitsBudget(value, budget)) {
        const budgetText = budget === null ? '未知' : String(budget);
        antitruncToast('warning', `建议值 max_tokens=${value} 不小于可用预算 ${budgetText}，未应用：需先调高上下文/降低输出预算。`);
        return;
    }
    // 用户点击才写，不静默覆盖。
    settings.openai_max_tokens = value;
    if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
    antitrunc.suggestedMaxTokens = null;
    renderAntitrunc();
    antitruncToast('success', `已应用建议值 max_tokens=${value}。`);
}

function markGuard(reason) {
    const first = !antitrunc.guardBlocked;
    antitrunc.guardBlocked = true;
    antitrunc.guardReason = reason;
    renderAntitrunc();
    if (first && !antitrunc.guardToastShown) {
        antitrunc.guardToastShown = true;
        // 按 reason 显示具体字段，不再一律说“函数调用开启”。
        antitruncToast('warning', L.antitruncGuardMessage(reason));
    }
}

// 清理插件上一次写入的旧键（评审 B / U6）：仅当当前 body 与 lastInjectedBody
// 完全相等时移除两键；用户改过的 body（键序、其他字段、同名键值变化）不触碰。
// 所有早退路径（开关关/未连接/非网关目标/清单失效/守卫触发）都先经过这里。
// custom_exclude_body 同样只还原本次请求副本。
function cleanStaleAntitruncBody(generateData) {
    if (!isPlainObj(generateData)) return;
    const last = antitrunc.lastInjectedBody;
    if (typeof last === 'string' && typeof generateData.custom_include_body === 'string'
        && L.isStaleAntitruncBody(generateData.custom_include_body, last)) {
        generateData.custom_include_body = L.stripAntitruncKeys(generateData.custom_include_body);
        antitrunc.lastInjectedBody = null;
    }
    restoreInjectedExcludeBody(generateData);
}

// 只改本次请求副本，且只还原插件写入过的那个对象：该副本的当前值仍等于写入值
// 才还原成写入前的原值（含键原本不存在的情形），用户改过的内容不触碰；不写回
// 酒馆设置。归属按请求对象身份判断，不跨请求比较文字。
function restoreInjectedExcludeBody(data) {
    if (!isPlainObj(data)) return;
    const injected = injectedExcludeBodies.get(data);
    if (!injected) return;
    injectedExcludeBodies.delete(data);
    if (data.custom_exclude_body !== injected.value) return;
    if (injected.present) {
        data.custom_exclude_body = injected.before;
    } else {
        delete data.custom_exclude_body;
    }
}

async function injectAntitrunc(generateData) {
    const data = isPlainObj(generateData) ? generateData : null;
    if (!data) return;
    // 先清理插件旧键：开关关/未连接/非网关目标/清单失效/守卫触发等所有早退
    // 路径都已经过这里（开关关的路径在 onChatCompletionSettingsReady 里调用）。
    cleanStaleAntitruncBody(data);
    if (!isPlanBound()) {
        // 未授权：开关回落关闭（renderAntitrunc 统一处理），本次不注入。
        renderAntitrunc();
        return;
    }

    const settings = freshChatSettings();
    if (!settings) return;
    const target = {
        chat_completion_source: settings.chat_completion_source,
        custom_url: typeof data.custom_url === 'string' ? data.custom_url : settings.custom_url,
    };
    // 第三道闸的固定域检查：非网关目标安静跳过（塞了无意义还漏信息）。
    if (!L.isGatewayCustomTarget(target)) return;
    if (!antitruncTargetStillGateway(data)) return;
    if (antitrunc.generationFailed) {
        // 生成失败后保持关闭，直到用户点击重试成功（无回退名单）。
        showAntitruncNote('生成失败：本次未注入，请点击“重新生成节名单”重试。');
        return;
    }
    if (typeof data.custom_include_body !== 'string') {
        showAntitruncNote('防截断注入面仅 Custom OpenAI-compatible 源可用（custom_include_body）；当前生成未携带注入面，未注入。');
        return;
    }

    // 守卫直接检查打包完的请求形态（不区分字段由谁写入）。先做顶层检查：
    // 即使节名单未生成/过期，也要让状态条反映当前请求的守卫事实。
    // generate_data 走默认口径：messages 缺失/非数组/空都算触发。
    const guards = L.checkAntitruncGuards(data);
    if (!guards.ok) {
        markGuard(guards.reason);
        return;
    }
    antitrunc.guardBlocked = false;
    antitrunc.guardReason = null;
    antitrunc.guardToastShown = false;
    renderAntitrunc();

    const preset = readSelectedPreset();
    if (!preset) {
        showAntitruncNote('未读取到选中的 OpenAI 预设，本次未注入。');
        return;
    }
    const entries = L.presetEntries(preset.presetJson);
    if (entries.length === 0) {
        showAntitruncNote('预设结构无法读取，本次未注入。');
        return;
    }
    const cache = readSectionsCache();
    const cached = await L.findAntitruncCacheEntry(cache, preset.name, entries);
    if (!antitruncTargetStillGateway(data)) return;
    if (!cached) {
        showAntitruncNote('节名单未生成或已过期：本次未注入，请生成/重新生成节名单。');
        // 惰性刷新面板状态（不调模型）。
        void evaluateAntitrunc();
        return;
    }
    // 缓存命中也要复核：读取/等待期间预设可能已变（评审 H）。
    const freshStructural = await currentPresetStructuralFingerprint(
        preset.name, cached.identifiers, cached.layers,
    );
    if (!antitruncTargetStillGateway(data)) return;
    if (freshStructural !== cached.key) {
        applyAntitruncView(preset.name, cached, freshStructural, true);
        showAntitruncNote('预设结构已变动，点击重新生成；生成前防截断暂停。本次未注入。');
        return;
    }
    touchCacheEntry(cache, cached.cacheKey);

    // 顶层守卫已在前面检查；合并后的 custom_include_body 由 merge 再做一次
    // （合并体口径：messages 可以缺席，只有“存在但非法”才触发）。U6：只有
    // body 与 lastInjectedBody 完全相等才视为插件自有；用户同名键优先。
    const merged = L.mergeAntitruncBody(data.custom_include_body, cached.sections, {
        lastInjectedBody: antitrunc.lastInjectedBody,
    });
    if (!merged.ok) {
        if (typeof merged.reason === 'string' && merged.reason.startsWith('antitrunc_guard_')) {
            markGuard(merged.reason);
            return;
        }
        if (merged.reason === 'antitrunc_body_user_override') {
            showAntitruncNote('防截断分节未注入：custom_include_body 里已有同名的 apercus_antitrunc 键且值不同，按用户内容优先跳过；如需插件注入请先移除这两个用户键。');
            return;
        }
        showAntitruncNote(merged.reason === 'antitrunc_body_unparseable'
            ? '防截断分节未注入：custom_include_body 不是 JSON（可能为 YAML），无法安全合并。'
            : '防截断分节未注入：合并校验未通过。');
        return;
    }
    // 工具声明剥离：把工具类顶层键并入本次请求副本的 custom_exclude_body
    // （ST Custom 源发出前按该 YAML 清单删键）。只改副本、不写回酒馆设置；
    // 重复注入不重复追加，用户已有排除项原样保留。
    const excludeBefore = {
        present: Object.hasOwn(data, 'custom_exclude_body'),
        value: data.custom_exclude_body,
    };
    const excluded = L.appendExcludeKeys(excludeBefore.value, L.ANTITRUNC_EXCLUDE_KEYS);
    if (!excluded.ok) {
        showAntitruncNote(excluded.reason === 'antitrunc_exclude_body_unsupported'
            ? '防截断分节未注入：custom_exclude_body 不是「一行一个 - 字段名」的写法，插件无法安全追加排除项；改成该写法后重试。'
            : '防截断分节未注入：custom_exclude_body 不是 YAML 文本，无法安全追加排除项。');
        return;
    }

    data.custom_include_body = merged.body;
    antitrunc.lastInjectedBody = merged.body;
    data.custom_exclude_body = excluded.body;
    injectedExcludeBodies.set(data, {
        value: excluded.body,
        before: excludeBefore.value,
        present: excludeBefore.present,
    });

    // 注入成功即同步运行态（缓存命中、指纹有效）。
    antitrunc.presetName = preset.name;
    antitrunc.sections = cached.sections.slice();
    antitrunc.layers = { ...cached.layers };
    antitrunc.structuralFingerprint = cached.key;
    antitrunc.sectionsKey = cached.key;
    antitrunc.cacheHit = true;
    antitrunc.fingerprintExpired = false;
    antitrunc.generationFailed = false;
    hideAntitruncNote();

    const tokensNow = typeof data.max_tokens === 'number' && Number.isFinite(data.max_tokens)
        ? data.max_tokens
        : (typeof data.max_completion_tokens === 'number' && Number.isFinite(data.max_completion_tokens)
            ? data.max_completion_tokens
            : null);
    const floor = L.antitruncFloorTokens(cached.sections.length);
    if (tokensNow !== null && floor !== null && tokensNow < floor) {
        antitrunc.suggestedMaxTokens = floor;
        if (antitrunc.floorToastValue !== floor) {
            antitrunc.floorToastValue = floor;
            antitruncToast('warning', `防截断分节：max_tokens ${tokensNow} 低于建议下限 ${floor}，正文可能被截断。`);
        }
    } else {
        antitrunc.suggestedMaxTokens = null;
        antitrunc.floorToastValue = null;
    }
    renderAntitrunc();
}

// F7：ST 1.17.0 在 online_status 变化时 emitAndWait(ONLINE_STATUS_CHANGED,
// online_status)（script.js:7053-7057）。特性检测订阅；payload 是状态字符串，
// 同步进最新 ctx 并重渲染状态行（绝不把插件判定写成“已连接”）。
function onOnlineStatusChanged(value) {
    try {
        refreshCtx();
        if (ctx && typeof value === 'string') ctx.onlineStatus = value;
        renderStatus();
    } catch {
        // 状态显示失败不影响生成。
    }
}

function init() {
    ctx = getContext();
    if (!ctx) return;
    antitrunc.supported = detectAntitruncSupport();
    attach();
    const events = ctx.event_types;
    const canListen = isPlainObj(events) && ctx.eventSource
        && typeof ctx.eventSource.on === 'function';
    // G3：F11 清理钩子不依赖 antitrunc.supported，只要事件源与设置可用就注册；
    // B2 生成/评估逻辑仍在 supported 门内。
    if (canListen && typeof events.PRESET_CHANGED === 'string') {
        ctx.eventSource.on(events.PRESET_CHANGED, onPresetChanged);
    }
    // H1：特性检测订阅（ST 1.17.0 events.js 有该事件）；监听器返回清理 Promise，
    // emit 会 await 它，从而阻塞后续 source change/reconnect。
    if (canListen && typeof events.OAI_PRESET_CHANGED_BEFORE === 'string') {
        ctx.eventSource.on(events.OAI_PRESET_CHANGED_BEFORE, onPresetChangedBefore);
    }
    if (canListen && typeof events.CHAT_COMPLETION_SETTINGS_READY === 'string') {
        ctx.eventSource.on(events.CHAT_COMPLETION_SETTINGS_READY, onChatCompletionSettingsReady);
    }
    if (antitrunc.supported) {
        void evaluateAntitrunc();
    }
    // GENERATE_AFTER_DATA 由记忆 runtime 转发（dry-run 仅作预览校准）；
    // 面板入口与 runtime 共用 onGenerateAfterData，不重复订阅。
    if (canListen && typeof events.ONLINE_STATUS_CHANGED === 'string') {
        ctx.eventSource.on(events.ONLINE_STATUS_CHANGED, onOnlineStatusChanged);
    }
    // G7：页面卸载/隐藏时清理周期状态刷新与连接轮询。
    if (typeof window.addEventListener === 'function') {
        window.addEventListener('pagehide', cleanupTimers);
        window.addEventListener('beforeunload', cleanupTimers);
        // 后台标签的定时器会被浏览器节流（最长可到分钟级），而展开态的设计
        // 前提是「≤1 个短周期内发现重绑」。切回前台时主动校验一次，把这段
        // 被节流的窗口收窄到 0；已渲染的旧摘要不会一直挂到下一次定时请求。
        // 外层扩展抽屉的开合只改 #rm_extensions_block 的 class，不触发内层
        // inline-drawer-toggle，也不一定伴随窗口 focus（ST 自己的导航栏）。
        // 不观察它，用户在「内层仍 up + 外层被关掉」后再从导航栏打开，周期表
        // 会一直停在 60min，也拿不到一次新的摘要。
        const outer = document.getElementById('rm_extensions_block');
        if (outer && typeof MutationObserver === 'function') {
            let outerHidden = outer.classList.contains('closedDrawer');
            const observer = new MutationObserver(() => {
                const hidden = outer.classList.contains('closedDrawer');
                const reopened = outerHidden && !hidden;
                outerHidden = hidden;
                if (!els) return;
                if (!els.drawerIcon.classList.contains('up')) return;
                if (hidden) {
                    // 变不可见：立刻收周期，不必等下一次判定。
                    ensureStatusRefresh(true);
                    return;
                }
                // 变可见：重取一次并重新计周期；外层重新可见时再跑一次
                // reload 核对（幂等）。
                void refreshStatus();
                void refreshAccountSummary();
                if (reopened) void runMemoryReloadPass();
                ensureStatusRefresh(true);
            });
            observer.observe(outer, { attributes: true, attributeFilter: ['class'] });
        }
        window.addEventListener('focus', () => {
            if (!els) return;
            // 可见性判定与周期表同源：内层 up 但外层抽屉关着时，用户看不到
            // 面板，切回窗口没必要取数。
            if (!els.drawerIcon.classList.contains('up')) return;
            const outerPanel = document.getElementById('rm_extensions_block');
            if (outerPanel && outerPanel.classList.contains('closedDrawer')) return;
            // 先让 /status 确认代际，再取摘要：反过来会在「另一标签已退出」时
            // 多发一条注定被拒的请求，还会把摘要的 409 落到日志里。
            //
            // 不能要求「序号只推进了一拍」：周期刷新一旦抢占本请求，本次回调
            // 会让路，而周期刷新自己只更新状态、不补摘要——于是切回窗口后摘要
            // 一直停在旧值。这里等**所有**后发请求落定，再按最终状态决定是否
            // 取摘要；落定判据用序号是否还在变（refreshStatus 每轮只自增一次）。
            // 先发起本次刷新，再等 statusInflight：直接等 refreshStatus() 的返回值
            // 会在渲染阶段抛错时变成一条 rejected 链，回调根本进不来，还留下未处理
            // 的拒绝；statusInflight 已归一为不拒绝（见 refreshStatus）。
            void refreshStatus();
            void statusInflight.then(async () => {
                // 周期刷新可能抢占本次请求：被抢占的那次不更新 state.status，
                // 所以不能只等自己这一发。等**最新那次**落定，再看最终状态。
                // 用 promise 而非轮询——刷新每次都会替换 statusInflight。
                let settled = statusInflight;
                while (settled) {
                    await settled;
                    if (settled === statusInflight) break;
                    settled = statusInflight;
                }
                if (!L.isAuthorized(state.status)) return;
                void refreshAccountSummary();
            });
            ensureStatusRefresh(true);
        });
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
    init();
}
