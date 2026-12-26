'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let B;

before(async () => {
    B = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'search-budget.mjs')).href);
});

test('search budget allows at most three generation requests', () => {
    let budget = B.createSearchBudget();
    for (let i = 0; i < 3; i += 1) {
        assert.equal(B.canStartSearchRequest(budget), true);
        const consumed = B.consumeSearchRequest(budget);
        assert.equal(consumed.ok, true);
        budget = consumed.budget;
    }
    assert.equal(budget.requestsUsed, 3);
    assert.equal(B.canStartSearchRequest(budget), false);
    assert.equal(B.consumeSearchRequest(budget).reason, 'request_limit');
});

test('search budget allows at most five tool calls in total', () => {
    let budget = B.createSearchBudget();
    const first = B.recordSearchToolCalls(budget, 3);
    assert.equal(first.ok, true);
    budget = first.budget;
    assert.equal(B.canCallSearchTools(budget, 2), true);
    assert.equal(B.canCallSearchTools(budget, 3), false);
    const second = B.recordSearchToolCalls(budget, 2);
    assert.equal(second.ok, true);
    budget = second.budget;
    assert.equal(budget.toolCallsUsed, 5);
    assert.equal(B.recordSearchToolCalls(budget, 1).reason, 'tool_call_limit');
});

test('search budget fails closed on invalid values and does not mutate input', () => {
    const budget = B.createSearchBudget();
    const next = B.consumeSearchRequest(budget);
    assert.equal(budget.requestsUsed, 0);
    assert.equal(next.budget.requestsUsed, 1);
    assert.equal(B.canStartSearchRequest(null), false);
    assert.equal(B.consumeSearchRequest({ requestsUsed: -1, toolCallsUsed: 0 }).ok, false);
    assert.equal(B.recordSearchToolCalls(budget, 0).ok, false);
    assert.equal(B.recordSearchToolCalls(budget, 1.5).ok, false);
});
