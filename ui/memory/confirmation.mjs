/**
 * Freshness checks for user-confirmed assistant operations.
 *
 * Callers capture expected_rev / expected_updatedAt / snapshot_token /
 * sources token in the preview, then recheck against current state at confirm.
 */

const FIELD_REASONS = Object.freeze({
    rev: 'rev_changed',
    updatedAt: 'updated_at_changed',
    snapshotToken: 'snapshot_changed',
    sourcesToken: 'sources_changed',
});
const FIELDS = Object.keys(FIELD_REASONS);

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isToken(value) {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function validExpectedValue(field, value) {
    if (field === 'rev' || field === 'updatedAt') return isNonNegativeInteger(value);
    return isToken(value);
}

/**
 * @param {object} expected subset of {rev, updatedAt, snapshotToken, sourcesToken}
 * @param {object} current current values for those fields
 */
export function guardConfirmation(input) {
    if (!input || typeof input !== 'object'
        || !input.expected || typeof input.expected !== 'object'
        || Array.isArray(input.expected)
        || !input.current || typeof input.current !== 'object'
        || Array.isArray(input.current)) {
        return { ok: false, reason: 'input_invalid' };
    }

    const fields = Object.keys(input.expected);
    if (fields.length === 0) return { ok: false, reason: 'input_invalid' };
    for (const field of fields) {
        if (!FIELDS.includes(field)) return { ok: false, reason: 'expected_field_invalid' };
        if (!validExpectedValue(field, input.expected[field])) {
            return { ok: false, reason: 'expected_field_invalid' };
        }
        if (!validExpectedValue(field, input.current[field])) {
            return { ok: false, reason: 'current_field_invalid' };
        }
    }

    for (const field of fields) {
        if (input.current[field] !== input.expected[field]) {
            return { ok: false, reason: FIELD_REASONS[field] };
        }
    }
    return { ok: true };
}
