/**
 * Pure recall state machine.
 *
 * No SillyTavern imports, timers, network calls, or persistence. The caller
 * owns the clock, requestId generation, and actual prompt injection.
 */

export const RECALL_STATUSES = Object.freeze(['searching', 'ready', 'empty', 'timeout']);

function isEpoch(value) {
    return Number.isInteger(value) && value >= 0;
}

function isRequestId(value) {
    return typeof value === 'string' && value.length > 0;
}

function validMatches(matches) {
    if (!Array.isArray(matches)) return false;
    return matches.every((match) => (
        match !== null && typeof match === 'object' && !Array.isArray(match)
        && typeof match.id === 'string' && match.id.length > 0
        && (match.sources === undefined || Array.isArray(match.sources))
    ));
}

function cloneWith(recall, patch) {
    return { ...recall, ...patch };
}

function cloneMatches(matches) {
    return matches.map((match) => ({
        ...match,
        ...(Array.isArray(match.sources)
            ? { sources: match.sources.map((source) => (
                source && typeof source === 'object' ? { ...source } : source
            )) }
            : {}),
    }));
}

/**
 * Create the searching record for one dispatch. The caller supplies a fresh
 * requestId and the memory epoch active at dispatch time.
 */
export function createDispatch(requestId, epoch) {
    if (!isRequestId(requestId) || !isEpoch(epoch)) return null;
    return {
        status: 'searching',
        requestId,
        epoch,
        matches: [],
        consumed: false,
    };
}

/**
 * A new tag may dispatch only when there is no recall or the old record is
 * already consumed. All unconsumed states keep the current recall.
 */
export function canDispatch(recall) {
    return recall === null || recall === undefined || recall.consumed === true;
}

/**
 * Apply one search result. Only the current searching recall with matching
 * requestId and epoch may transition; every other result is discarded.
 */
export function settleSearchResult(recall, result) {
    if (!recall || recall.status !== 'searching' || recall.consumed === true) {
        return { applied: false, recall };
    }
    if (!result || typeof result !== 'object') {
        return { applied: false, recall };
    }
    if (!isRequestId(result.requestId) || !isEpoch(result.epoch)
        || !validMatches(result.matches)) {
        return { applied: false, recall };
    }
    if (result.requestId !== recall.requestId || result.epoch !== recall.epoch) {
        return { applied: false, recall };
    }

    if (result.matches.length > 0) {
        return {
            applied: true,
            recall: cloneWith(recall, {
                status: 'ready',
                matches: cloneMatches(result.matches),
                consumed: false,
            }),
        };
    }
    return {
        applied: true,
        recall: cloneWith(recall, {
            status: 'empty',
            matches: [],
            consumed: true,
        }),
    };
}

/**
 * Apply the 60-second timeout transition. Only the matching searching request
 * may time out; late results are discarded elsewhere.
 */
export function settleSearchTimeout(recall, requestId, epoch) {
    if (!recall || recall.status !== 'searching' || recall.consumed === true) {
        return { applied: false, recall };
    }
    if (!isRequestId(requestId) || !isEpoch(epoch)
        || requestId !== recall.requestId || epoch !== recall.epoch) {
        return { applied: false, recall };
    }
    return {
        applied: true,
        recall: cloneWith(recall, {
            status: 'timeout',
            matches: [],
            consumed: true,
        }),
    };
}

/**
 * Decide whether a ready recall is consumed by this generation.
 *
 * `newUserMessage` must be true only after the ST events and chat[] confirm an
 * actual new user message. Swipe/continue/regenerate pass false and keep ready.
 */
export function consumeReadyOnGeneration(recall, options) {
    const { epoch, newUserMessage } = options && typeof options === 'object' ? options : {};
    if (!recall || recall.consumed === true) {
        return { applied: false, recall };
    }
    if (!isEpoch(epoch)) {
        return { applied: false, recall };
    }
    if (recall.epoch !== epoch) {
        return {
            applied: true,
            recall: cloneWith(recall, {
                status: 'empty',
                matches: [],
                consumed: true,
            }),
        };
    }
    if (recall.status !== 'ready' || newUserMessage !== true) {
        return { applied: false, recall };
    }
    return {
        applied: true,
        recall: cloneWith(recall, { consumed: true }),
    };
}

/**
 * Chat switch/load or destructive rollback invalidates every unconsumed recall
 * as empty + consumed. Already-consumed records are left for display/cleanup.
 */
export function invalidateRecall(recall) {
    if (!recall) return recall;
    if (recall.consumed === true) return recall;
    return cloneWith(recall, {
        status: 'empty',
        matches: [],
        consumed: true,
    });
}

/**
 * Re-check recall matches after a rollback. Matches whose event id is no longer
 * in `validEntryIds` are removed. Some remaining matches stay ready (unless the
 * record was already consumed); none remaining becomes empty + consumed.
 */
export function reconcileRecallAfterRollback(recall, validEntryIds) {
    if (!recall || typeof recall !== 'object') return recall;
    if (!Array.isArray(validEntryIds)) return recall;
    if (recall.status === 'searching') return invalidateRecall(recall);
    // Malformed persisted matches are treated as no usable matches.
    if (!Array.isArray(recall.matches)) return invalidateRecall(recall);
    const valid = new Set(validEntryIds);
    const remaining = recall.matches.filter((match) => match && valid.has(match.id));

    if (remaining.length === recall.matches.length) return recall;
    if (remaining.length === 0) {
        return cloneWith(recall, {
            status: 'empty',
            matches: [],
            consumed: true,
        });
    }
    if (recall.consumed === true) {
        return cloneWith(recall, { matches: remaining });
    }
    return cloneWith(recall, {
        status: 'ready',
        matches: remaining,
        consumed: false,
    });
}

/**
 * True only when this recall may be injected into the current generation.
 */
export function canInjectRecall(recall, epoch) {
    return Boolean(recall)
        && recall.status === 'ready'
        && recall.consumed === false
        && isEpoch(epoch)
        && recall.epoch === epoch;
}

/**
 * Clear a consumed display record at the next dispatch or request end.
 */
export function clearConsumedRecall(recall) {
    return recall && recall.consumed === true ? null : recall;
}
