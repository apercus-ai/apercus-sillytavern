'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { createStMock } = require('./helpers/st-mock.js');

let Runtime;
let Recall;
let Resolve;
let Prompt;
let Inject;
let SearchBudget;

before(async () => {
    Runtime = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'runtime.mjs')).href);
    Recall = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall.mjs')).href);
    Resolve = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall-resolve.mjs')).href);
    Prompt = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall-prompt.mjs')).href);
    Inject = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'injection.mjs')).href);
    SearchBudget = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'search-budget.mjs')).href);
});

function tokensOf(text) {
    return Array.from(String(text)).length;
}

function makeChatWithHiddenFloors() {
    const st = createStMock({ chatId: 'chat-recall' });
    st.chat.push(st.makeAssistantMessage('旧日事件正文', { is_system: true }));
    st.chat.push(st.makeAssistantMessage('事件邻楼正文', { is_system: true }));
    return st;
}

const entries = [
    {
        id: '1-1', status: 'ok', rev: 1, s: '旧日事件摘要',
        sources: [{ messageid: 0, hash: '0000000000000000', role: 'assistant', hiddenByMemory: true }],
    },
    {
        id: '1-2', status: 'ok', rev: 1, s: '邻楼摘要',
        sources: [{ messageid: 1, hash: '0000000000000001', role: 'assistant', hiddenByMemory: true }],
    },
];

function createRecallProvider(st, options = {}) {
    let recall = options.recall ?? null;
    let pending = null;
    let seq = 0;
    const log = {
        requests: 0,
        toolCalls: 0,
        tagDetections: 0,
        ignoredDispatches: 0,
        builds: 0,
        recallWrites: [],
        chatResets: 0,
    };
    const candidates = options.candidates ?? [{ id: '1-1', sources: [{ messageid: 0 }] }];
    const summaries = options.summaries ?? { '1-1': '旧日事件摘要' };

    function setRecallLocal(next) {
        recall = next;
        log.recallWrites.push(next);
    }

    function makeMatches(resolvedEvents) {
        return resolvedEvents.map((event) => ({
            id: event.eventId,
            sources: event.messageids.map((messageid) => ({
                messageid,
                hash: messageid.toString(16).padStart(16, '0'),
            })),
        }));
    }

    function settleText(requestId, epoch, finalText) {
        const parsed = Resolve.parseRecallFinalText(finalText);
        let events = [];
        if (parsed.ok) {
            const resolved = Resolve.resolveRecallMatches({
                ids: parsed.ids,
                candidates,
            });
            if (resolved.ok) events = resolved.events;
        }
        const settled = Recall.settleSearchResult(recall, {
            requestId,
            epoch,
            matches: makeMatches(events),
        });
        if (settled.applied) setRecallLocal(settled.recall);
        return settled;
    }

    function runSearchScript(requestId, epoch) {
        let budget = SearchBudget.createSearchBudget();
        const steps = options.steps ?? ['tool', 'final'];
        const finalText = options.finalText ?? '{"ids":["1-1","9-9"]}';
        for (const step of steps) {
            if (!SearchBudget.canStartSearchRequest(budget)) break;
            const consumed = SearchBudget.consumeSearchRequest(budget);
            if (!consumed.ok) break;
            budget = consumed.budget;
            log.requests += 1;
            if (step === 'tool') {
                const tool = SearchBudget.recordSearchToolCalls(budget, 1);
                if (tool.ok) budget = tool.budget;
                if (tool.ok) log.toolCalls += 1;
                continue;
            }
            if (step === 'final') settleText(requestId, epoch, finalText);
        }
        return budget;
    }

    function isEligibleNeighbor(messageid) {
        const message = st.chat[messageid];
        if (!message || message.is_system !== true) return false;
        return entries.some((entry) => entry.status === 'ok'
            && entry.sources.some((source) => source.messageid === messageid
                && source.hiddenByMemory === true));
    }

    const provider = {
        getEpoch: () => options.epoch ?? 1,
        getRecall: () => recall,
        setRecall: ({ recall: next }) => setRecallLocal(next),
        buildRecallBlock: async () => {
            log.builds += 1;
            if (!recall || recall.status !== 'ready' || recall.consumed === true) {
                return { block: null };
            }
            const plan = Inject.planRecallInjection({
                events: recall.matches.map((match) => ({
                    id: match.id,
                    sources: match.sources.map((source) => ({
                        messageid: source.messageid,
                        tokens: tokensOf(st.chat[source.messageid]?.mes ?? ''),
                    })),
                    summaryTokens: tokensOf(summaries[match.id] ?? ''),
                })),
                maxInjectMessages: options.maxInjectMessages ?? 4,
                maxInjectTokens: options.maxInjectTokens ?? 20,
            });
            if (!plan.ok) return { block: null };

            const parts = [];
            const sourceMessageIds = [];
            for (const selected of plan.selected) {
                if (selected.mode === 'sources') {
                    for (const messageid of selected.messageids) {
                        const message = st.chat[messageid];
                        if (!message) continue;
                        parts.push(message.mes);
                        sourceMessageIds.push(messageid);
                    }
                } else {
                    parts.push(summaries[selected.eventId]);
                }
            }
            const neighbors = [];
            const seen = new Set();
            for (const messageid of sourceMessageIds) {
                for (const candidate of [messageid - 1, messageid + 1]) {
                    if (candidate < 0 || candidate >= st.chat.length) continue;
                    if (sourceMessageIds.includes(candidate) || seen.has(candidate)) continue;
                    seen.add(candidate);
                    neighbors.push({
                        messageid: candidate,
                        tokens: tokensOf(st.chat[candidate].mes),
                        eligible: isEligibleNeighbor(candidate),
                    });
                }
            }
            const neighborPlan = Inject.planRecallNeighborFloors({
                sourceMessageIds,
                neighbors,
                remainingMessages: plan.remainingMessages,
                remainingTokens: plan.remainingTokens,
            });
            if (neighborPlan.ok) {
                for (const messageid of neighborPlan.addedMessageIds) {
                    parts.push(st.chat[messageid].mes);
                }
            }
            if (parts.length === 0) return { block: null };
            return Prompt.renderRecallBlock(parts);
        },
        getStateBlocks: async () => ({}),
        onTagDetected: async (info) => {
            log.tagDetections += 1;
            if (!Recall.canDispatch(recall)) {
                log.ignoredDispatches += 1;
                return;
            }
            const requestId = `req-${++seq}`;
            const dispatch = Recall.createDispatch(requestId, info.epoch);
            if (!dispatch) return;
            setRecallLocal(dispatch);
            if (options.deferred === true) {
                pending = { requestId, epoch: info.epoch };
                return;
            }
            runSearchScript(requestId, info.epoch);
        },
        onChatReset: async () => {
            log.chatResets += 1;
            if (recall) setRecallLocal(Recall.invalidateRecall(recall));
            pending = null;
        },
    };

    return {
        provider,
        log,
        getRecall() { return recall; },
        getPending() { return pending; },
        resolvePending(finalText) {
            if (!pending) return { applied: false, recall };
            const { requestId, epoch } = pending;
            pending = null;
            return settleText(requestId, epoch, finalText);
        },
        // A failed search (network error, runtime timeout, non-success answer)
        // is reported as an empty result with no matches; no separate timeout
        // status exists.
        failPending() {
            if (!pending) return { applied: false, recall };
            const { requestId, epoch } = pending;
            pending = null;
            const failed = Recall.settleSearchResult(recall, { requestId, epoch, matches: [] });
            if (failed.applied) setRecallLocal(failed.recall);
            return failed;
        },
    };
}

function capturePrompts(st) {
    const prompts = [];
    st.eventSource.on(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, () => {
        prompts.push(st.activePrompts());
    });
    return prompts;
}

test('full recall round: tag dispatches search, resolves, injects source+neighbor and consumes', async () => {
    const st = makeChatWithHiddenFloors();
    const p = createRecallProvider(st);
    const prompts = capturePrompts(st);
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({
        type: 'normal',
        userText: '第一问',
        replyText: '回复<!--apercus-recall-->',
        chunks: ['回复', '回复<!--apercus-recall-->'],
    });

    assert.equal(prompts.length, 1);
    assert.equal('apercus_recall' in prompts[0], false);
    assert.equal(p.log.tagDetections, 1);
    assert.equal(p.log.requests, 2);
    assert.equal(p.log.toolCalls, 1);
    assert.equal(p.getRecall().status, 'ready');
    assert.equal(p.getRecall().consumed, false);
    assert.equal(st.chat[st.chat.length - 1].mes, '回复');

    await st.generate({ type: 'normal', userText: '第二问', replyText: '回答二' });

    assert.equal(prompts.length, 2);
    const block = prompts[1].apercus_recall;
    assert.equal(typeof block, 'string');
    assert.ok(block.includes(Prompt.RECALL_CONTINUATION_HINT));
    assert.ok(block.includes('旧日事件正文'));
    assert.ok(block.includes('事件邻楼正文'));
    assert.equal(p.log.builds, 1);
    assert.equal(p.getRecall().status, 'ready');
    assert.equal(p.getRecall().consumed, true);
    assert.equal(st.extensionPrompts.apercus_recall.value, '');

    await st.generate({ type: 'normal', userText: '第三问', replyText: '回答三' });
    assert.equal(prompts.length, 3);
    assert.equal('apercus_recall' in prompts[2], false);
    assert.equal(p.log.builds, 1);
});

test('searching recall injects neutral hint across a round, then injects ready result next round', async () => {
    const st = makeChatWithHiddenFloors();
    const p = createRecallProvider(st, { deferred: true });
    const prompts = capturePrompts(st);
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({
        type: 'normal',
        userText: '问一',
        replyText: '答一<!--apercus-recall-->',
        chunks: ['答一', '答一<!--apercus-recall-->'],
    });
    assert.equal(p.getRecall().status, 'searching');
    assert.equal(p.getRecall().consumed, false);
    assert.equal(p.log.requests, 0);

    await st.generate({ type: 'normal', userText: '问二', replyText: '答二' });
    assert.equal(prompts[1].apercus_recall, Prompt.renderRecallSearchingBlock());
    assert.equal(p.getRecall().status, 'searching');
    assert.equal(p.getRecall().consumed, false);
    assert.equal(p.log.builds, 0);
    assert.equal(st.extensionPrompts.apercus_recall.value, '');

    const resolved = p.resolvePending('{"ids":["1-1"]}');
    assert.equal(resolved.applied, true);
    assert.equal(p.getRecall().status, 'ready');
    assert.equal(p.getRecall().consumed, false);

    await st.generate({ type: 'normal', userText: '问三', replyText: '答三' });
    const block = prompts[2].apercus_recall;
    assert.ok(block.includes('旧日事件正文'));
    assert.equal(p.getRecall().consumed, true);
    assert.equal(p.log.builds, 1);
});

test('request failure settles empty+consumed, discards late result, empty output consumes, chat reset drops in-flight search', async () => {
    const st = makeChatWithHiddenFloors();
    const p = createRecallProvider(st, { deferred: true });
    const prompts = capturePrompts(st);
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({
        type: 'normal',
        userText: '问一',
        replyText: '答一<!--apercus-recall-->',
        chunks: ['答一<!--apercus-recall-->'],
    });
    const failed = p.failPending();
    assert.equal(failed.applied, true);
    assert.equal(p.getRecall().status, 'empty');
    assert.equal(p.getRecall().consumed, true);
    const late = Recall.settleSearchResult(p.getRecall(), {
        requestId: p.getRecall().requestId,
        epoch: p.getRecall().epoch,
        matches: [{ id: '1-1', sources: [{ messageid: 0, hash: '0000000000000000' }] }],
    });
    assert.equal(late.applied, false);
    assert.equal(p.getRecall().status, 'empty');
    assert.equal(p.getRecall().consumed, true);

    await st.generate({ type: 'normal', userText: '问二', replyText: '答二' });
    assert.equal('apercus_recall' in prompts[1], false);
    assert.equal(p.log.builds, 0);

    // A consumed record can be replaced by a new tag; unknown ids become empty.
    await st.generate({
        type: 'normal',
        userText: '问三',
        replyText: '答三<!--apercus-recall-->',
        chunks: ['答三<!--apercus-recall-->'],
    });
    assert.equal(p.getRecall().status, 'searching');
    const empty = p.resolvePending('{"ids":["9-9"]}');
    assert.equal(empty.applied, true);
    assert.equal(p.getRecall().status, 'empty');
    assert.equal(p.getRecall().consumed, true);

    // Start another search, then switch chats: the old in-flight result is dropped.
    await st.generate({
        type: 'normal',
        userText: '问四',
        replyText: '答四<!--apercus-recall-->',
        chunks: ['答四<!--apercus-recall-->'],
    });
    assert.equal(p.getRecall().status, 'searching');
    await st.switchChat({
        chatId: 'chat-other',
        chat: [{ name: 'You', is_user: true, is_system: false, mes: '新聊天', extra: {}, send_date: 1 }],
        chatMetadata: {},
    });
    assert.equal(p.getRecall().status, 'empty');
    assert.equal(p.getRecall().consumed, true);
    assert.equal(p.getPending(), null);
    assert.ok(p.log.chatResets >= 1);
});

test('ready recall whose events are all dropped becomes empty+consumed without injection', async () => {
    const st = makeChatWithHiddenFloors();
    const searching = Recall.createDispatch('req-drop', 1);
    const ready = Recall.settleSearchResult(searching, {
        requestId: 'req-drop',
        epoch: 1,
        matches: [{ id: '1-1', sources: [{ messageid: 0, hash: '0000000000000000' }] }],
    }).recall;
    const p = createRecallProvider(st, {
        recall: ready,
        maxInjectTokens: 1,
    });
    const prompts = capturePrompts(st);
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({ type: 'normal', userText: '问一', replyText: '答一' });
    assert.equal('apercus_recall' in prompts[0], false);
    assert.equal(p.log.builds, 1);
    assert.equal(p.getRecall().status, 'empty');
    assert.equal(p.getRecall().consumed, true);
    assert.ok(p.log.recallWrites.some((item) => item.status === 'empty' && item.consumed === true));
});
