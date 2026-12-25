/**
 * Hard request/tool-call budget for one recall search run.
 * No retries; both counters are per recall dispatch. The search loop runs at
 * most 3 generation requests and 5 tool calls in total.
 */

export const RECALL_MAX_REQUESTS = 3;
export const RECALL_MAX_TOOL_CALLS = 5;

function isValidBudget(budget) {
    return budget !== null && typeof budget === 'object'
        && Number.isInteger(budget.requestsUsed) && budget.requestsUsed >= 0
        && Number.isInteger(budget.toolCallsUsed) && budget.toolCallsUsed >= 0;
}

export function createSearchBudget() {
    return { requestsUsed: 0, toolCallsUsed: 0 };
}

export function canStartSearchRequest(budget) {
    if (!isValidBudget(budget)) return false;
    return budget.requestsUsed < RECALL_MAX_REQUESTS
        && budget.toolCallsUsed <= RECALL_MAX_TOOL_CALLS;
}

export function consumeSearchRequest(budget) {
    if (!isValidBudget(budget)) return { ok: false, reason: 'budget_invalid' };
    if (!canStartSearchRequest(budget)) return { ok: false, reason: 'request_limit' };
    return {
        ok: true,
        budget: { ...budget, requestsUsed: budget.requestsUsed + 1 },
    };
}

export function canCallSearchTools(budget, count = 1) {
    if (!isValidBudget(budget) || !Number.isInteger(count) || count < 1) return false;
    return budget.toolCallsUsed + count <= RECALL_MAX_TOOL_CALLS;
}

export function recordSearchToolCalls(budget, count = 1) {
    if (!isValidBudget(budget) || !Number.isInteger(count) || count < 1) {
        return { ok: false, reason: 'budget_invalid' };
    }
    if (!canCallSearchTools(budget, count)) return { ok: false, reason: 'tool_call_limit' };
    return {
        ok: true,
        budget: { ...budget, toolCallsUsed: budget.toolCallsUsed + count },
    };
}
