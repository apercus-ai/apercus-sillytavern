/**
 * Recall search loop (`memory-retrieval.md` §4.2–4.4).
 *
 * Pure ESM: no SillyTavern imports, timers, network calls or persistence. All
 * I/O (token counting and the model request) is injected by the caller.
 */

import {
    READ_SUMMARIES_INPUT_SCHEMA,
    validateReadSummariesInput,
} from './search-schema.mjs';
import { RECALL_MAX_REQUESTS, RECALL_MAX_TOOL_CALLS } from './search-budget.mjs';
import { parseRecallFinalText, resolveRecallMatches } from './recall-resolve.mjs';
import { findRosterCharacter, normalizeName } from './roster.mjs';

export const RECALL_SEARCH_OUTPUT_RESERVE = 2048;
export const READ_SUMMARIES_TOOL_NAME = 'read_summaries';

const READ_SUMMARIES_TOOL_DESCRIPTION =
    '检索被隐藏的更早剧情摘要，只返回 {items:[{id,s,entities}],total}，'
    + '不返回隐藏原文、来源或楼层号。过滤条件全部可选、可同时使用（同时满足才命中）：'
    + 'entities 按角色名或别称经人物名册展开后匹配内联实体的统一叫法或任一别名；'
    + 'q 为关键词数组（1–8 个，每个 1–8 字），在摘要、实体名与别名中做忽略大小写的子串匹配，'
    + 'q_mode 为 any（任一命中，默认）或 all（全部命中）；'
    + 'messageid_from / messageid_to 按事件任一来源的楼层区间筛选'
    + '（召回模型看不到楼层号，通常不填）；'
    + 'order 为 desc（默认，按最大 messageid 降序）或 asc。'
    + '结果不分页，一次返回全部命中；结果放不进本次请求时返回 '
    + '{"error":"too_large","total":N,"counts":{"entities":[{"name","type","count"}]}}，'
    + '请增加过滤条件后再调用。';

const RECALL_SEARCH_SYSTEM_PROMPT =
    '你是剧情记忆检索助手。你只能使用 read_summaries 工具检索被隐藏的更早剧情摘要，'
    + '不能直接回答剧情，也不能调用其他工具。\n\n'
    + '规则：\n'
    + '- 第一轮必须调用 read_summaries（tool_choice 为 required），不能直接给出最终答案。\n'
    + '- 最多进行 3 轮模型请求，累计最多 5 次工具调用；工具已返回摘要时，条数多不构成重搜理由，'
    + '请直接阅读结果并选择；只有结果不可用（例如 too_large）或没有命中时才需要再调用。\n'
    + '- 有明确目标时直接按目标筛选：可以用 entities（角色名或别称，会经人物名册展开匹配正式名与全部别称）'
    + '和 q（关键词数组，1–8 个，每个 1–8 字，q_mode 为 any 任一命中或 all 全部命中；'
    + '在摘要、实体名与别名中做忽略大小写的子串匹配）过滤；目标不明确或很宽时可以不带条件取全量。'
    + '多个条件同时满足才命中。若返回 {"error":"too_large",...}，必须增加过滤条件后再次调用。\n'
    + '- 工具返回的摘要是被隐藏的更早剧情，只包含摘要 id、摘要文本 s 与实体 entities；'
    + '你看不到隐藏原文，不要猜测或编造原文内容。\n'
    + '- 最终回答只输出 JSON：{"ids":["1-1","1-2"]}，不要输出任何其他文字或 Markdown。'
    + 'ids 只能包含本次 read_summaries 工具结果中出现过的摘要 id，按与当前剧情的相关度从高到低排列，'
    + '数量由你判断；不要编造或使用未在工具结果中出现过的 id。没有合适的摘要时输出 {"ids":[]}。';

const ROSTER_SECTION_HEADER = '人物名册（正式名 = 别称、别称）：';

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function cloneData(value) {
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(value);
        } catch {
            // Fall through to a JSON copy for plain data.
        }
    }
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return value;
    }
}

function cloneMessages(messages) {
    return messages.map((message) => cloneData(message));
}

/**
 * Build the single tool definition sent on every search request. Each call
 * returns a fresh copy so callers cannot mutate the shared schema.
 */
export function buildReadSummariesTool() {
    return {
        type: 'function',
        function: {
            name: READ_SUMMARIES_TOOL_NAME,
            description: READ_SUMMARIES_TOOL_DESCRIPTION,
            parameters: cloneData(READ_SUMMARIES_INPUT_SCHEMA),
        },
    };
}

/**
 * Build the first request messages: the fixed system prompt (with the roster
 * section appended only when roster lines exist) followed by the snapshotted
 * user/assistant messages in order.
 *
 * @param {{snapshot?: Array<{role:'user'|'assistant', content:string}>, rosterLines?: string[]}} [input]
 */
export function buildSearchMessages(input = {}) {
    const source = isPlainObject(input) ? input : {};
    const { snapshot, rosterLines } = source;
    const lines = Array.isArray(rosterLines)
        ? rosterLines.filter((line) => typeof line === 'string' && line.length > 0)
        : [];
    let systemContent = RECALL_SEARCH_SYSTEM_PROMPT;
    if (lines.length > 0) {
        systemContent += `\n\n${ROSTER_SECTION_HEADER}\n${lines.join('\n')}`;
    }
    const messages = [{ role: 'system', content: systemContent }];
    if (Array.isArray(snapshot)) {
        for (const message of snapshot) {
            if (!isPlainObject(message)) continue;
            if (message.role !== 'user' && message.role !== 'assistant') continue;
            if (typeof message.content !== 'string') continue;
            messages.push({ role: message.role, content: message.content });
        }
    }
    return messages;
}

function sanitizeRoster(characters) {
    if (!Array.isArray(characters)) return [];
    return characters.filter((character) => isPlainObject(character)
        && typeof character.name === 'string'
        && (character.aliases === undefined || Array.isArray(character.aliases)));
}

function expandEntityTerms(roster, name) {
    const normalized = normalizeName(name);
    if (!normalized) return [];
    const character = findRosterCharacter(roster, name);
    const values = character ? [character.name, ...(character.aliases ?? [])] : [name];
    const terms = [];
    const seen = new Set();
    for (const value of values) {
        if (typeof value !== 'string') continue;
        const folded = normalizeName(value);
        if (!folded || seen.has(folded)) continue;
        seen.add(folded);
        terms.push(folded);
    }
    return terms;
}

function isUsableEntry(entry) {
    return isPlainObject(entry)
        && entry.status === 'ok'
        && typeof entry.id === 'string'
        && typeof entry.s === 'string'
        && Array.isArray(entry.entities)
        && Array.isArray(entry.sources);
}

function entryMatchesEntityTerms(entry, terms) {
    if (!Array.isArray(terms) || terms.length === 0) return false;
    const wanted = new Set(terms);
    for (const entity of entry.entities) {
        if (!isPlainObject(entity)) continue;
        if (typeof entity.name === 'string' && wanted.has(normalizeName(entity.name))) {
            return true;
        }
        if (Array.isArray(entity.aliases)) {
            for (const alias of entity.aliases) {
                if (typeof alias === 'string' && wanted.has(normalizeName(alias))) return true;
            }
        }
    }
    return false;
}

function entryTexts(entry) {
    const texts = [];
    if (typeof entry.s === 'string') texts.push(normalizeName(entry.s));
    for (const entity of entry.entities) {
        if (!isPlainObject(entity)) continue;
        if (typeof entity.name === 'string') texts.push(normalizeName(entity.name));
        if (Array.isArray(entity.aliases)) {
            for (const alias of entity.aliases) {
                if (typeof alias === 'string') texts.push(normalizeName(alias));
            }
        }
    }
    return texts.filter((text) => text.length > 0);
}

function entryMatchesKeywords(entry, keywords, qMode) {
    const texts = entryTexts(entry);
    const matches = (keyword) => keyword.length > 0
        && texts.some((text) => text.includes(keyword));
    return qMode === 'all' ? keywords.every(matches) : keywords.some(matches);
}

function entryInRange(entry, from, to) {
    if (from === undefined && to === undefined) return true;
    return entry.sources.some((source) => {
        if (!isPlainObject(source) || !isNonNegativeInteger(source.messageid)) return false;
        if (from !== undefined && source.messageid < from) return false;
        if (to !== undefined && source.messageid > to) return false;
        return true;
    });
}

function maxMessageidOf(entry) {
    let max = -1;
    for (const source of entry.sources) {
        if (isPlainObject(source) && isNonNegativeInteger(source.messageid)
            && source.messageid > max) {
            max = source.messageid;
        }
    }
    return max;
}

function cloneEntities(entities) {
    const cloned = [];
    for (const entity of entities) {
        if (!isPlainObject(entity)) continue;
        const copy = { name: entity.name, type: entity.type };
        if (Array.isArray(entity.aliases)) copy.aliases = [...entity.aliases];
        cloned.push(copy);
    }
    return cloned;
}

function computeEntityCounts(items) {
    const byKey = new Map();
    for (const item of items) {
        if (!isPlainObject(item) || !Array.isArray(item.entities)) continue;
        const seenInItem = new Set();
        for (const entity of item.entities) {
            if (!isPlainObject(entity)) continue;
            if (typeof entity.name !== 'string' || typeof entity.type !== 'string') continue;
            const folded = normalizeName(entity.name);
            if (!folded) continue;
            const key = `${entity.type}\u0000${folded}`;
            if (seenInItem.has(key)) continue;
            seenInItem.add(key);
            const existing = byKey.get(key);
            if (existing) existing.count += 1;
            else byKey.set(key, { name: entity.name, type: entity.type, count: 1 });
        }
    }
    return [...byKey.values()];
}

function makeTooLargeWithCounts(result) {
    return {
        error: 'too_large',
        total: result.total,
        counts: { entities: computeEntityCounts(result.items) },
    };
}

function makeTooLargeMinimal(result) {
    return { error: 'too_large', total: result.total };
}

function safeBudgetOk(budgetCheck, value) {
    try {
        const checked = budgetCheck(value);
        return Boolean(checked && checked.ok === true);
    } catch {
        return false;
    }
}

function applyBudgetCheck(result, budgetCheck) {
    if (typeof budgetCheck !== 'function') return result;
    if (safeBudgetOk(budgetCheck, result)) return result;
    const withCounts = makeTooLargeWithCounts(result);
    if (safeBudgetOk(budgetCheck, withCounts)) return withCounts;
    return makeTooLargeMinimal(result);
}

/**
 * Execute `read_summaries` against valid entries.
 *
 * `budgetCheck(result)` is an optional synchronous callback returning
 * `{ok:true}` when the result fits the next request or `{ok:false}` otherwise.
 * When it rejects the full result, the `too_large` envelope with entity counts
 * is tried; if that is rejected too, the minimal `{error:'too_large',total}`
 * envelope is returned. No input is mutated.
 */
export function executeReadSummaries({
    entries,
    characters,
    input,
    budgetCheck,
} = {}) {
    const checked = validateReadSummariesInput(input);
    if (!checked.ok) return { error: 'invalid_arguments' };

    const roster = sanitizeRoster(characters);
    const sourceEntries = Array.isArray(entries) ? entries : [];
    const entityFilters = Array.isArray(input.entities)
        ? input.entities.map((name) => expandEntityTerms(roster, name))
        : null;
    const keywords = Array.isArray(input.q)
        ? input.q.map((keyword) => normalizeName(keyword))
        : null;
    const qMode = input.q_mode ?? 'any';
    const from = input.messageid_from;
    const to = input.messageid_to;
    const order = input.order ?? 'desc';

    const matched = [];
    for (let index = 0; index < sourceEntries.length; index += 1) {
        const entry = sourceEntries[index];
        if (!isUsableEntry(entry)) continue;
        if (entityFilters !== null
            && !entityFilters.some((terms) => entryMatchesEntityTerms(entry, terms))) {
            continue;
        }
        if (keywords !== null && !entryMatchesKeywords(entry, keywords, qMode)) continue;
        if (!entryInRange(entry, from, to)) continue;
        matched.push({ entry, index, maxMessageid: maxMessageidOf(entry) });
    }

    matched.sort((left, right) => {
        const difference = order === 'asc'
            ? left.maxMessageid - right.maxMessageid
            : right.maxMessageid - left.maxMessageid;
        return difference !== 0 ? difference : left.index - right.index;
    });

    const items = matched.map(({ entry }) => ({
        id: entry.id,
        s: entry.s,
        entities: cloneEntities(entry.entities),
    }));
    return applyBudgetCheck({ items, total: items.length }, budgetCheck);
}

function normalizeToolCall(call) {
    if (!isPlainObject(call)) return null;
    if (typeof call.id !== 'string' || call.id.length === 0) return null;
    const fn = call.function;
    if (!isPlainObject(fn) || typeof fn.name !== 'string' || fn.name.length === 0) return null;
    let argumentsText;
    if (typeof fn.arguments === 'string') {
        argumentsText = fn.arguments;
    } else if (fn.arguments === undefined) {
        argumentsText = '';
    } else if (fn.arguments === null) {
        argumentsText = 'null';
    } else {
        try {
            argumentsText = JSON.stringify(fn.arguments);
        } catch {
            argumentsText = '';
        }
    }
    return { id: call.id, name: fn.name, argumentsText };
}

function isSuccessfulToolResult(result) {
    return isPlainObject(result)
        && !Object.prototype.hasOwnProperty.call(result, 'error')
        && Array.isArray(result.items);
}

function collectCandidateItems(result, entriesById, candidates) {
    for (const item of result.items) {
        if (!isPlainObject(item) || typeof item.id !== 'string' || candidates.has(item.id)) {
            continue;
        }
        const entry = entriesById.get(item.id);
        if (!entry || !Array.isArray(entry.sources)) continue;
        const sources = [];
        const seenMessageids = new Set();
        for (const source of entry.sources) {
            if (!isPlainObject(source) || !isNonNegativeInteger(source.messageid)
                || seenMessageids.has(source.messageid)) {
                continue;
            }
            seenMessageids.add(source.messageid);
            sources.push({ messageid: source.messageid, hash: source.hash });
        }
        if (sources.length === 0) continue;
        candidates.set(item.id, { id: item.id, sources });
    }
}

function isAdmissibleCount(count) {
    return isPlainObject(count)
        && count.status === 'ok'
        && count.scope === 'request'
        && count.accuracy === 'exact'
        && isNonNegativeInteger(count.total);
}

function countFits(count, requestTokenBudget) {
    return isAdmissibleCount(count)
        && count.total + RECALL_SEARCH_OUTPUT_RESERVE <= requestTokenBudget;
}

async function safeCall(hook, request) {
    try {
        return await hook(request);
    } catch {
        return null;
    }
}

function emptyResult(state, reason) {
    return {
        ok: true,
        status: 'empty',
        matches: [],
        reason,
        requests: state.requests,
        toolCalls: state.toolCalls,
    };
}

function readyResult(state, matches) {
    return {
        ok: true,
        status: 'ready',
        matches,
        reason: 'selected',
        requests: state.requests,
        toolCalls: state.toolCalls,
    };
}

function failResult(reason) {
    return {
        ok: false,
        status: 'empty',
        matches: [],
        reason,
        requests: 0,
        toolCalls: 0,
    };
}

async function candidateFits(context, candidateResult) {
    const toolMessage = {
        role: 'tool',
        tool_call_id: context.callId,
        content: JSON.stringify(candidateResult),
    };
    const candidateMessages = cloneMessages([
        ...context.baseMessages,
        context.assistantMessage,
        ...context.turnToolMessages,
        toolMessage,
    ]);
    const requestView = {
        model: context.model,
        messages: candidateMessages,
        tools: [buildReadSummariesTool()],
        tool_choice: 'auto',
    };
    const count = await safeCall(context.countRequestTokens, requestView);
    return countFits(count, context.requestTokenBudget);
}

async function fitToolResultForNextRequest(context) {
    if (!isSuccessfulToolResult(context.result)) return context.result;
    if (await candidateFits(context, context.result)) return context.result;
    const withCounts = makeTooLargeWithCounts(context.result);
    if (await candidateFits(context, withCounts)) return withCounts;
    return makeTooLargeMinimal(context.result);
}

function validateInitialInput(input) {
    if (!isPlainObject(input)) return 'input_invalid';
    if (typeof input.model !== 'string' || input.model.length === 0) return 'input_invalid';
    if (!Number.isInteger(input.requestTokenBudget) || input.requestTokenBudget <= 0) {
        return 'input_invalid';
    }
    if (!Array.isArray(input.entries)) return 'input_invalid';
    if (typeof input.countRequestTokens !== 'function' || typeof input.callModel !== 'function') {
        return 'input_invalid';
    }
    if (input.characters !== undefined && !Array.isArray(input.characters)) {
        return 'input_invalid';
    }
    if (input.messages !== undefined) {
        if (!Array.isArray(input.messages) || input.messages.length === 0) {
            return 'input_invalid';
        }
        for (const message of input.messages) {
            if (!isPlainObject(message) || typeof message.role !== 'string'
                || message.role.length === 0 || typeof message.content !== 'string') {
                return 'input_invalid';
            }
        }
        return null;
    }
    if (!Array.isArray(input.snapshot) || input.snapshot.length > 3) return 'input_invalid';
    for (const message of input.snapshot) {
        if (!isPlainObject(message)
            || (message.role !== 'user' && message.role !== 'assistant')
            || typeof message.content !== 'string') {
            return 'input_invalid';
        }
    }
    if (input.rosterLines !== undefined
        && (!Array.isArray(input.rosterLines)
            || input.rosterLines.some((line) => typeof line !== 'string'))) {
        return 'input_invalid';
    }
    return null;
}

async function runRecallSearchInner(input) {
    const invalid = validateInitialInput(input);
    if (invalid) return failResult(invalid);

    const { model, requestTokenBudget, entries, countRequestTokens, callModel } = input;
    const characters = input.characters ?? [];
    const initialMessages = input.messages !== undefined
        ? cloneMessages(input.messages)
        : buildSearchMessages({ snapshot: input.snapshot, rosterLines: input.rosterLines ?? [] });

    const entriesById = new Map();
    for (const entry of entries) {
        if (isPlainObject(entry) && typeof entry.id === 'string' && !entriesById.has(entry.id)) {
            entriesById.set(entry.id, entry);
        }
    }

    const state = {
        messages: initialMessages,
        requests: 0,
        toolCalls: 0,
        candidates: new Map(),
    };

    while (state.requests < RECALL_MAX_REQUESTS) {
        const toolChoice = state.requests === 0 ? 'required' : 'auto';
        const tool = buildReadSummariesTool();
        const countRequest = {
            model,
            messages: cloneMessages(state.messages),
            tools: [tool],
            tool_choice: toolChoice,
        };
        const count = await safeCall(countRequestTokens, countRequest);
        if (!isAdmissibleCount(count)) return emptyResult(state, 'count_unavailable');
        if (count.total + RECALL_SEARCH_OUTPUT_RESERVE > requestTokenBudget) {
            return emptyResult(state, 'over_budget');
        }

        state.requests += 1;
        const response = await safeCall(callModel, {
            messages: cloneMessages(state.messages),
            tools: [buildReadSummariesTool()],
            tool_choice: toolChoice,
        });
        if (!response || response.ok !== true) return emptyResult(state, 'request_failed');
        if (!isPlainObject(response.message)) return emptyResult(state, 'response_invalid');

        const message = response.message;
        if (message.content !== undefined && message.content !== null
            && typeof message.content !== 'string') {
            return emptyResult(state, 'response_invalid');
        }
        const content = typeof message.content === 'string' ? message.content : '';
        const rawToolCalls = message.tool_calls;
        if (rawToolCalls !== undefined && rawToolCalls !== null && !Array.isArray(rawToolCalls)) {
            return emptyResult(state, 'response_invalid');
        }
        const toolCalls = Array.isArray(rawToolCalls) ? rawToolCalls : [];

        if (toolCalls.length === 0) {
            const parsed = parseRecallFinalText(content);
            if (!parsed.ok) return emptyResult(state, 'invalid_output');
            const resolved = resolveRecallMatches({
                ids: parsed.ids,
                candidates: [...state.candidates.values()],
            });
            if (!resolved.ok) return emptyResult(state, 'invalid_output');
            const matches = [];
            for (const event of resolved.events) {
                const entry = entriesById.get(event.eventId);
                if (!entry || !Array.isArray(entry.sources)) continue;
                const sourceByMessageid = new Map();
                for (const source of entry.sources) {
                    if (isPlainObject(source) && isNonNegativeInteger(source.messageid)
                        && typeof source.hash === 'string' && source.hash.length > 0) {
                        sourceByMessageid.set(source.messageid, source);
                    }
                }
                const sources = [];
                for (const messageid of event.messageids) {
                    const source = sourceByMessageid.get(messageid);
                    if (source) sources.push({ messageid, hash: source.hash });
                }
                if (sources.length > 0) matches.push({ id: event.eventId, sources });
            }
            if (matches.length === 0) return emptyResult(state, 'no_matches');
            return readyResult(state, matches);
        }

        if (state.requests >= RECALL_MAX_REQUESTS) return emptyResult(state, 'request_limit');
        if (state.toolCalls + toolCalls.length > RECALL_MAX_TOOL_CALLS) {
            return emptyResult(state, 'tool_call_limit');
        }
        const normalizedCalls = [];
        for (const call of toolCalls) {
            const normalized = normalizeToolCall(call);
            if (!normalized) return emptyResult(state, 'response_invalid');
            normalizedCalls.push(normalized);
        }

        const assistantMessage = {
            role: 'assistant',
            content,
            tool_calls: normalizedCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: call.argumentsText },
            })),
        };
        const turnToolMessages = [];

        for (const call of normalizedCalls) {
            state.toolCalls += 1;
            let result;
            if (call.name !== READ_SUMMARIES_TOOL_NAME) {
                result = { error: 'invalid_arguments' };
            } else {
                let parsedArguments;
                let parseOk = true;
                try {
                    parsedArguments = JSON.parse(call.argumentsText);
                } catch {
                    parseOk = false;
                }
                result = parseOk
                    ? executeReadSummaries({ entries, characters, input: parsedArguments })
                    : { error: 'invalid_arguments' };
            }

            const fitted = await fitToolResultForNextRequest({
                result,
                callId: call.id,
                model,
                requestTokenBudget,
                countRequestTokens,
                baseMessages: state.messages,
                assistantMessage,
                turnToolMessages,
            });
            turnToolMessages.push({
                role: 'tool',
                tool_call_id: call.id,
                content: JSON.stringify(fitted),
            });
            if (isSuccessfulToolResult(fitted)) {
                collectCandidateItems(fitted, entriesById, state.candidates);
            }
        }

        state.messages = [...state.messages, assistantMessage, ...turnToolMessages];
    }

    return emptyResult(state, 'request_limit');
}

/**
 * Run one recall search loop (max 3 requests, max 5 tool calls, no retries).
 *
 * The caller injects both network hooks:
 * - `countRequestTokens(requestView)` receives `{model, messages, tools,
 *   tool_choice}` (the same body shape as `POST /memory/count`) and resolves to
 *   a `memory-retrieval.md` §5.6 result. The caller wires it to the estimator,
 *   stripping `model` from the request view because the estimator takes it as
 *   an option: `(view) => { const { model, ...request } = view; return
 *   countRequestTokens(request, { model, source: 'gateway' }); }`.
 * - `callModel({messages, tools, tool_choice})` resolves to
 *   `{ok:true, message:{content?, tool_calls?}}` or `{ok:false, kind?}`; the
 *   caller normalizes `choices[0].message` from ST's raw generate response.
 *
 * Never throws. Returns `{ok:true, status:'ready'|'empty', matches, reason,
 * requests, toolCalls}`; invalid input returns `{ok:false, status:'empty',
 * matches:[], reason:'input_invalid', requests:0, toolCalls:0}`.
 *
 * @param {{
 *   model: string,
 *   requestTokenBudget: number,
 *   messages?: Array<object>,
 *   snapshot?: Array<{role:'user'|'assistant', content:string}>,
 *   rosterLines?: string[],
 *   entries: Array<object>,
 *   characters?: Array<object>,
 *   countRequestTokens: (requestView: object) => (object|Promise<object>),
 *   callModel: (request: object) => (object|Promise<object>)
 * }} input
 */
export async function runRecallSearch(input) {
    try {
        return await runRecallSearchInner(input);
    } catch {
        return failResult('unexpected_error');
    }
}
