/**
 * Long-term state analysis: window planning, request building, result
 * validation, writeback computation and the catch-up chain.
 *
 * One analysis is one model call over the next N floors. Every model- or
 * data-facing step is an injected async function; this module never estimates
 * tokens and never touches SillyTavern or persistence.
 */

import { hashText } from './tag-codec.mjs';
import {
    ANALYSIS_INTERVAL,
    STATE_LIMITS,
    validateStateBlock,
    validateStateConfig,
    validateStateProgress,
    validateStateAnalysisOutput,
} from './state-schema.mjs';
import { applyRosterOps, findRosterCharacter, renderRosterLines, validateRoster } from './roster.mjs';
import { buildAnalysisSnapshot, guardAnalysisWriteback } from './state-guard.mjs';
import { DEFAULT_OUTPUT_RESERVE_TOKENS } from './compression.mjs';

// Consecutive failed runs before a run is flagged `error`.
export const STATE_FAILURE_ERROR_THRESHOLD = 3;
// One automatic resend per window, for an invalid model answer only.
export const STATE_ANALYSIS_MAX_ATTEMPTS = 2;
// A whole-request count the analysis is admitted on (`memory-retrieval.md` §5.5).
// An approximation is used as it is; anything else is no count.
const ADMITTED_COUNT_ACCURACY = ['exact', 'approx'];

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value) {
    return Number.isInteger(value) && value >= 1;
}

function deepEqual(left, right) {
    if (left === right) return true;
    if (Array.isArray(left) && Array.isArray(right)) {
        return left.length === right.length && left.every((item, index) => deepEqual(item, right[index]));
    }
    if (!isPlainObject(left) || !isPlainObject(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length
        && keys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]));
}

function keepLast(list, max) {
    return list.length > max ? list.slice(list.length - max) : list;
}

// A floor is one chat entry at its own index. `readable` is false for entries
// the analysis must not read (hidden by the user, system or tool entries):
// they keep their number, but their text is never used or sent.
function isFloorView(floor) {
    return isPlainObject(floor) && isNonNegativeInteger(floor.messageid)
        && typeof floor.text === 'string'
        && typeof floor.role === 'string' && floor.role.length > 0
        && typeof floor.readable === 'boolean'
        && (floor.name === undefined || typeof floor.name === 'string');
}

function validateFloors(floors) {
    if (!Array.isArray(floors)) return 'floors_invalid';
    for (let index = 0; index < floors.length; index += 1) {
        if (!isFloorView(floors[index]) || floors[index].messageid !== index) {
            return `floor_${index}_invalid`;
        }
    }
    return null;
}

function floorText(floor) {
    return floor.readable ? floor.text : '';
}

function validateInterval(interval) {
    return Number.isInteger(interval)
        && interval >= ANALYSIS_INTERVAL.min && interval <= ANALYSIS_INTERVAL.max;
}

function windowError(floors, window) {
    if (!Array.isArray(floors) || !isPlainObject(window)
        || !isNonNegativeInteger(window.start) || !isNonNegativeInteger(window.end)
        || window.start > window.end || window.end >= floors.length) {
        return 'window_invalid';
    }
    return null;
}

/**
 * Decide where the next analysis starts and how many floors are unanalyzed.
 *
 * Floors are counted by position: every chat entry occupies a number. Without
 * progress everything is pending. With progress the entry at that position is
 * compared by hash: a match continues after it; a mismatch (edit, swipe,
 * deletion, shift) re-reads from that position itself.
 *
 * @param {{
 *   floors: Array<{messageid:number, text:string, role:string, readable:boolean, name?:string}>,
 *   progress: {messageid:number, hash:string}|null,
 *   interval?: number,
 *   force?: boolean
 * }} input
 */
export function planStateAnalysisWindow(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    const floorsError = validateFloors(input.floors);
    if (floorsError) return { ok: false, reason: floorsError };
    if (!validateStateProgress(input.progress ?? null).ok) return { ok: false, reason: 'progress_invalid' };
    const interval = input.interval ?? ANALYSIS_INTERVAL.default;
    if (!validateInterval(interval)) return { ok: false, reason: 'interval_invalid' };

    let start = 0;
    // The recorded floor is no longer what it was (edit, swipe, deletion or a
    // shift after floors were removed): re-read from that position and say so.
    let mismatch = false;
    const progress = input.progress ?? null;
    if (progress !== null) {
        const anchor = input.floors[progress.messageid];
        mismatch = !anchor || hashText(floorText(anchor)) !== progress.hash;
        start = mismatch ? progress.messageid : progress.messageid + 1;
    }
    start = Math.min(start, input.floors.length);
    const pending = input.floors.length - start;
    return {
        ok: true,
        start,
        pending,
        mismatch,
        // Automatic analysis waits for a full interval; a manual run reads
        // whatever is left and its last window may be shorter.
        due: pending >= (input.force === true ? 1 : interval),
        windowSize: Math.min(interval, pending),
    };
}

function stateAnalysisSystemPrompt(maxCommit) {
    return [
        '你维护剧情的长期人物状态。读人物名册、各人物当前状态和本次给到的楼层原文，输出名册改动，以及需要记录状态的人物的分析字段。只输出一个 JSON 对象，不要解释，不要 Markdown 代码块。',
        '',
        '输出格式：',
        '{"roster":[{"op":"new","name":"正式名","aliases":["别称"]},{"op":"alias","name":"正式名或已有别称","alias":"新别称"},{"op":"merge","from":"被并入者的名字","into":"保留者的名字"}],"characters":[{"name":"名册里的正式名或别称","why":"当前阶段与最近变化原因","whyFrom":[楼层号],"rel":{"kind":"当前关系态度","facts":"相关的持续事实或稳定特征"},"commit":[{"id":"沿用已有条目的id","text":"长期约定","status":"open"},{"text":"新增条目不写id","status":"open"}],"arc":{"moments":["发生了什么 → 改变了什么"]}]}',
        'roster 和 characters 都可以为空：这一段没有任何人物有东西可记时，输出 {"roster":[],"characters":[]}。',
        '楼层每行以 #楼号 开头，楼号从 0 起；whyFrom 填楼号。',
        '',
        '名册规则：',
        '- 已在名册中的名字不再新建。正文表明某名字是既有角色的另一种叫法时报 alias；正文尚未表明时（如伪装身份的陌生人）先报 new，揭示后再报 merge；发现两条是同一人时必须报 merge。',
        '- 只为你要记录状态的人物报 new，没有东西可记的人物不报名册。',
        '- name、from、into 都写名册里的正式名。每个别称 1 到 8 字，只能是一个称呼，不含顿号、逗号、斜杠、分号或括号；「老板」「大哥」这类谁都能叫的泛称不算别称。',
        '- 报 merge 的同一次输出里必须写出 into 这个人物的分析字段，把 from 人物值得保留的状态写进去，可以写成「作为某身份时……」。from 人物的旧约定在这里当作新条目，不要沿用它的 commit id。',
        '',
        '人物状态规则：',
        `- 只写名册里的人物；写出的人物必须给全 why、whyFrom、rel、commit、arc 五个字段。why 最多 ${STATE_LIMITS.whyMaxLength} 字；whyFrom 是引起这次变化的楼层号，最多 ${STATE_LIMITS.whyFromMaxItems} 个。`,
        '- rel 必填：陌生、初次相遇、敌对都是明确关系。kind 是当前关系态度的短句；facts 写与当前关系有关的持续事实或稳定人物特征，要具体，不写临时情绪。',
        `- commit 只记长期约定、承诺或交易：沿用当前状态里仍存在条目的 id，新增条目不写 id，最多 ${maxCommit} 条。`,
        '- arc.moments 按时间先后列出把人物推到当前阶段的长期关键时刻，带着旧节点一起写。',
        '- 不输出 ext。',
    ].join('\n');
}

function renderBlock(block) {
    // rev and ext are plugin- or user-owned: the analysis neither rewrites them.
    return JSON.stringify({
        why: block.why,
        whyFrom: block.whyFrom,
        rel: block.rel,
        commit: block.commit,
        arc: block.arc,
    });
}

function renderFloor(floor) {
    if (!floor.readable) return `#${floor.messageid}（已隐藏）`;
    const speaker = floor.name ? ` ${floor.name}` : '';
    return `#${floor.messageid}${speaker}（${floor.role}）：${floor.text}`;
}

/**
 * Build the request for one window: the system prompt, the analysis profile as
 * its own message when present, then roster, current blocks and the floors.
 * Also returns the source snapshot of the window for the writeback guard.
 *
 * @param {{
 *   floors: Array,                 // the window, in chat order
 *   characters: Array,             // roster
 *   blocks: Object,                // StateBlock by roster id
 *   maxCommit: number,
 *   analysisProfile?: string
 * }} input
 */
export async function buildStateAnalysisRequest(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    if (!Array.isArray(input.floors) || input.floors.length === 0) {
        return { ok: false, reason: 'floors_invalid' };
    }
    for (let index = 0; index < input.floors.length; index += 1) {
        if (!isFloorView(input.floors[index])) return { ok: false, reason: `floor_${index}_invalid` };
    }
    if (!validateRoster(input.characters).ok) return { ok: false, reason: 'characters_invalid' };
    if (!isPlainObject(input.blocks)) return { ok: false, reason: 'blocks_invalid' };
    if (!isNonNegativeInteger(input.maxCommit) || input.maxCommit > STATE_LIMITS.commitMaxItems) {
        return { ok: false, reason: 'max_commit_invalid' };
    }
    if (input.analysisProfile !== undefined && typeof input.analysisProfile !== 'string') {
        return { ok: false, reason: 'analysis_profile_invalid' };
    }
    const profile = (input.analysisProfile ?? '').trim();

    const stateLines = [];
    for (const character of input.characters) {
        const block = input.blocks[character.id];
        if (!block) continue;
        const checked = validateStateBlock(block);
        if (!checked.ok) return { ok: false, reason: 'block_invalid' };
        stateLines.push(`### ${character.name}\n${renderBlock(block)}`);
    }

    const first = input.floors[0].messageid;
    const last = input.floors[input.floors.length - 1].messageid;
    const messages = [{ role: 'system', content: stateAnalysisSystemPrompt(input.maxCommit) }];
    // The profile is a preference baseline: never mixed into the story text.
    if (profile) {
        messages.push({
            role: 'system',
            content: `## 分析画像\n以下是对话之外的用户偏好：怎么分析长期状态、怎么写名册与变化原因。它不是剧情事实。\n\n${profile}`,
        });
    }
    messages.push({
        role: 'user',
        content: [
            '## 人物名册',
            renderRosterLines(input.characters) || '（空）',
            '## 当前状态',
            stateLines.length ? stateLines.join('\n\n') : '（还没有任何人物的状态）',
            `## 本次读取的楼层（第 ${first} 到第 ${last} 楼）`,
            input.floors.map(renderFloor).join('\n\n'),
        ].join('\n\n'),
    });

    const snapshot = await buildAnalysisSnapshot(input.floors.map((floor) => ({
        messageid: floor.messageid,
        text: floorText(floor),
        role: floor.role,
    })));
    if (!snapshot.ok) return { ok: false, reason: snapshot.reason };
    return { ok: true, request: { messages }, snapshot: snapshot.snapshot };
}

function assignCommitId(usedIds) {
    let n = 1;
    while (usedIds.has(`A${n}`)) n += 1;
    const id = `A${n}`;
    usedIds.add(id);
    return id;
}

function invalidOutput(reason, path) {
    return { ok: false, kind: 'invalid_output', reason, path };
}

/**
 * Compute the state after one analysis result. Nothing is mutated and nothing
 * is persisted: the caller writes `next` back under the writeback guard.
 *
 * Roster ops apply first, so characters may be written in the same result that
 * creates or merges them. A written character's fields replace the old ones;
 * `ext` is never written by the analysis. A result structurally equal to the
 * old block leaves that block and its rev alone.
 *
 * @param {{
 *   characters: Array,
 *   blocks: Object,
 *   output: {roster: Array, characters: Array},
 *   floors: Array,                 // the whole chat, for the progress hash
 *   window: {start:number, end:number},
 *   maxCommit: number,
 *   generateId?: () => string
 * }} input
 */
export function applyStateAnalysisResult(input) {
    if (!isPlainObject(input) || !isPlainObject(input.output)) {
        return invalidOutput('input_invalid', 'output');
    }
    const floorsError = validateFloors(input.floors);
    if (floorsError) return invalidOutput(floorsError, 'floors');
    const badWindow = windowError(input.floors, input.window);
    if (badWindow) return invalidOutput(badWindow, 'window');
    if (!validateRoster(input.characters).ok) return invalidOutput('characters_invalid', 'characters');
    if (!isPlainObject(input.blocks)) return invalidOutput('blocks_invalid', 'blocks');
    if (!isNonNegativeInteger(input.maxCommit) || input.maxCommit > STATE_LIMITS.commitMaxItems) {
        return invalidOutput('max_commit_invalid', 'maxCommit');
    }

    const applied = applyRosterOps(input.characters, input.output.roster, { generateId: input.generateId });
    if (!applied.ok) return invalidOutput(applied.reason, applied.path);
    const checked = validateStateAnalysisOutput(input.output, {
        characters: applied.characters,
        blocks: input.blocks,
        merged: applied.merged,
    });
    if (!checked.ok) return invalidOutput(checked.reason, checked.path);

    const blocks = { ...input.blocks };
    const changes = [];
    const touched = new Set();
    for (const item of input.output.characters) {
        const character = findRosterCharacter(applied.characters, item.name);
        const baseline = input.blocks[character.id];
        const usedIds = new Set((baseline?.commit ?? []).map((entry) => entry.id));
        // Over the cap the earliest whole items are dropped before ids are assigned.
        const commit = keepLast(item.commit, input.maxCommit).map((entry) => ({
            id: entry.id === undefined ? assignCommitId(usedIds) : entry.id,
            text: entry.text,
            status: entry.status,
        }));

        // After a merge the absorbed block's user-added keys move to the
        // survivor; the survivor's own keys win.
        const ext = {};
        for (const merge of applied.merged) {
            if (merge.intoId === character.id) Object.assign(ext, input.blocks[merge.fromId]?.ext ?? {});
        }
        Object.assign(ext, baseline?.ext ?? {});

        const next = {
            rev: (baseline?.rev ?? 0) + 1,
            why: item.why,
            whyFrom: item.whyFrom,
            rel: item.rel,
            commit,
            // The stored block keeps only the most recent moments.
            arc: { moments: keepLast(item.arc.moments ?? [], STATE_LIMITS.arcMomentsMaxItems) },
            ...(Object.keys(ext).length ? { ext } : {}),
        };
        const blockChecked = validateStateBlock(next);
        if (!blockChecked.ok) {
            return invalidOutput(blockChecked.reason, `characters.${character.id}.${blockChecked.path}`);
        }
        touched.add(character.id);
        // Content equal to the old block: keep that block and its rev.
        if (baseline && deepEqual(next, { ...baseline, rev: next.rev })) continue;
        blocks[character.id] = next;
        changes.push({ id: character.id, from: baseline?.rev ?? 0, to: next.rev });
    }
    for (const merge of applied.merged) {
        touched.add(merge.fromId);
        delete blocks[merge.fromId];
    }

    const last = input.floors[input.window.end];
    return {
        ok: true,
        characters: applied.characters,
        blocks,
        progress: { messageid: last.messageid, hash: hashText(floorText(last)) },
        rosterOps: applied.applied,
        merged: applied.merged,
        changes,
        touched: [...touched],
    };
}

/**
 * Decide whether a computed result may be written back. The epoch, the roster,
 * the window floors at their coordinates and the rev of every character the
 * result touches must all be what they were when the request was built; any
 * difference discards the whole result.
 *
 * @param {{
 *   base: {epoch:number, characters:Array, blocks:Object, snapshot:Array, window:{start:number, end:number}},
 *   current: {epoch:number, characters:Array, blocks:Object, floors:Array, editing?: boolean}
 * }} input
 */
export async function guardStateWriteback(input) {
    if (!isPlainObject(input) || !isPlainObject(input.base) || !isPlainObject(input.current)) {
        return { ok: false, reason: 'input_invalid' };
    }
    const { base, current } = input;
    if (current.editing === true) return { ok: false, reason: 'user_editing' };
    if (current.epoch !== base.epoch) return { ok: false, reason: 'epoch_changed' };
    if (!deepEqual(current.characters, base.characters)) return { ok: false, reason: 'roster_changed' };
    const windowFloors = Array.isArray(current.floors)
        ? current.floors.slice(base.window.start, base.window.end + 1)
        : [];
    const snapshot = await buildAnalysisSnapshot(windowFloors.map((floor) => ({
        messageid: floor?.messageid,
        text: typeof floor?.text === 'string' && floor.readable === true ? floor.text : '',
        role: floor?.role,
    })));
    if (!snapshot.ok) return { ok: false, reason: 'source_changed' };

    // The source floors are checked even when the result writes nothing:
    // progress still advances past them.
    const touched = [null, ...(base.touched ?? [])];
    const currentBlocks = isPlainObject(current.blocks) ? current.blocks : {};
    for (const id of touched) {
        const guard = guardAnalysisWriteback({
            request: {
                epoch: base.epoch,
                baseRev: id === null ? 0 : base.blocks[id]?.rev ?? 0,
                snapshot: base.snapshot,
            },
            current: {
                epoch: current.epoch,
                rev: id === null ? 0 : currentBlocks[id]?.rev ?? 0,
                snapshot: snapshot.snapshot,
                editing: current.editing,
            },
        });
        if (!guard.ok) return guard;
    }
    return { ok: true };
}

function parseJsonObject(text) {
    if (typeof text !== 'string') return null;
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    // Models sometimes wrap the object in prose or a code fence.
    const candidates = text.trim().startsWith('{') ? [text] : [text.slice(first, last + 1)];
    for (const candidate of candidates) {
        try {
            const value = JSON.parse(candidate);
            if (isPlainObject(value)) return value;
        } catch {
            // Not JSON.
        }
    }
    return null;
}

function validateContext(context) {
    if (!isPlainObject(context)) return 'state_invalid';
    if (!isNonNegativeInteger(context.epoch)) return 'epoch_invalid';
    if (!validateRoster(context.characters).ok) return 'characters_invalid';
    if (!isPlainObject(context.blocks)) return 'blocks_invalid';
    if (!validateStateConfig(context.config).ok) return 'config_invalid';
    if (context.analysisProfile !== undefined && typeof context.analysisProfile !== 'string') {
        return 'analysis_profile_invalid';
    }
    return null;
}

/**
 * Create the analysis runner for one chat. The closure keeps the single-flight
 * flag and the consecutive-failure count; nothing is persisted here.
 *
 * @param {{
 *   getFloors: () => Promise<Array>,                    // the whole chat, index = messageid
 *   getState: () => Promise<{epoch, characters, blocks, progress, config, requestTokenBudget, analysisProfile}>,
 *   countRequestTokens: (request: object) => Promise<{status:'ok', accuracy:string, scope:string, total:number}|{status:'unavailable'}>,
 *   requestAnalysis: (request: object) => Promise<{ok:true, text:string}|{ok:false, kind:string}>,
 *   commitState: ({{ base, next }}) => Promise<{ok:true}|{ok:false, kind:string, pause?:boolean}>,
 *   outputReserveTokens?: number,
 *   generateId?: () => string
 * }} deps
 */
export function createStateAnalysisRunner(deps) {
    if (!isPlainObject(deps)) throw new TypeError('deps must be an object');
    for (const key of ['getFloors', 'getState', 'countRequestTokens', 'requestAnalysis', 'commitState']) {
        if (typeof deps[key] !== 'function') throw new TypeError(`${key} must be a function`);
    }
    const outputReserveTokens = deps.outputReserveTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS;
    if (!isNonNegativeInteger(outputReserveTokens)) {
        throw new TypeError('outputReserveTokens must be a non-negative integer');
    }

    let consecutiveFailures = 0;
    let running = false;
    // A failed analysis pauses automatic triggers until the user retries
    // manually (`long-term-state.md` §4「重发与失败」).
    let paused = false;

    async function callSafely(hook, ...args) {
        try {
            return await hook(...args);
        } catch {
            return undefined;
        }
    }

    async function readContext() {
        const context = await callSafely(deps.getState);
        const error = validateContext(context);
        if (error) return error;
        return { ...context, progress: context.progress ?? null };
    }

    // One window: build, admit, request, validate, commit. Only an invalid
    // model answer gets the one automatic resend; a failed request is never
    // resent.
    async function analyzeWindow(context, floors, window) {
        const built = await buildStateAnalysisRequest({
            floors: floors.slice(window.start, window.end + 1),
            characters: context.characters,
            blocks: context.blocks,
            maxCommit: context.config.maxCommit,
            analysisProfile: context.analysisProfile,
        });
        if (!built.ok) return { ok: false, kind: 'request_invalid', reason: built.reason };

        // Admission needs a count of the whole request within the budget
        // (`memory-retrieval.md` §5.5). An `approx` count is used as it is: no
        // coefficient, and it is not taken for an upper bound. No count, a
        // `rough` or unknown accuracy, a text-only count, or an over-budget
        // request: do not dispatch.
        const count = isPositiveInteger(context.requestTokenBudget)
            ? await callSafely(deps.countRequestTokens, built.request)
            : null;
        if (!count || count.status !== 'ok' || !ADMITTED_COUNT_ACCURACY.includes(count.accuracy)
            || count.scope !== 'request'
            || !isNonNegativeInteger(count.total)) {
            // The route rejected the request body itself (over the hard
            // content/total limit): the same window would fail forever, so it
            // is reported as its own unmet prerequisite.
            if (count && count.status === 'unavailable' && count.reason === 'invalid_request') {
                return { ok: false, kind: 'request_too_large' };
            }
            return { ok: false, kind: 'count_unavailable' };
        }
        if (count.total + outputReserveTokens > context.requestTokenBudget) {
            return { ok: false, kind: 'over_budget' };
        }

        const base = {
            epoch: context.epoch,
            characters: context.characters,
            blocks: context.blocks,
            snapshot: built.snapshot,
            window,
        };
        for (let attempt = 1; attempt <= STATE_ANALYSIS_MAX_ATTEMPTS; attempt += 1) {
            const response = await callSafely(deps.requestAnalysis, built.request);
            // A request that did not come back with an answer is a failed
            // request: resending it is left to the user.
            if (!response || response.ok !== true || typeof response.text !== 'string') {
                return { ok: false, kind: 'request_failed' };
            }
            const result = applyStateAnalysisResult({
                characters: context.characters,
                blocks: context.blocks,
                output: parseJsonObject(response.text),
                floors,
                window,
                maxCommit: context.config.maxCommit,
                generateId: deps.generateId,
            });
            if (!result.ok) {
                if (attempt < STATE_ANALYSIS_MAX_ATTEMPTS) continue;
                return { ok: false, kind: 'invalid_output' };
            }
            // The hook guards and writes under its own lock. `pause: false`
            // means the result was discarded because the state moved on.
            const commit = await callSafely(deps.commitState, { base: { ...base, touched: result.touched }, next: result });
            if (commit && commit.ok === true) {
                return { ok: true, result, estimated: count.accuracy === 'approx' };
            }
            if (commit && commit.pause === false) {
                return { ok: false, discarded: true, reason: commit.kind ?? 'source_changed' };
            }
            return { ok: false, kind: commit?.kind ?? 'apply_failed' };
        }
        return { ok: false, kind: 'invalid_output' };
    }

    /**
     * Analyze what is unanalyzed, N floors per request, back to back until
     * fewer than N floors remain (a manual `force` run reads them all). Stops
     * at the first failure, discard or missing token count (`stop` is then
     * `'unavailable'`, which is not a failure). A failure pauses automatic
     * runs until a manual `force` run succeeds or finds nothing to do.
     */
    async function run(options = {}) {
        if (running) return { ok: false, reason: 'busy' };
        const force = isPlainObject(options) && options.force === true;
        // Automatic triggers stay off while paused; nothing is read or sent.
        if (!force && paused) {
            return {
                ok: true,
                force: false,
                start: null,
                end: null,
                ran: 0,
                discarded: 0,
                estimated: false,
                progressMismatch: false,
                stop: 'paused',
                kind: null,
                consecutiveFailures,
                error: consecutiveFailures >= STATE_FAILURE_ERROR_THRESHOLD,
            };
        }
        running = true;
        const result = {
            ok: true,
            force,
            start: null,
            end: null,
            ran: 0,
            discarded: 0,
            // True when a request of this run was admitted on an approximate
            // count: the panel then says so.
            estimated: false,
            // True when this run re-read a progress floor that no longer
            // matched: the caller tells the user and leaves the rest to them.
            progressMismatch: false,
            stop: null,
            kind: null,
        };
        const finish = () => {
            running = false;
            // A manual run that did not fail resumes automatic triggers: it
            // either succeeded or found nothing to do / an unmet prerequisite.
            if (force && result.stop !== 'failure') paused = false;
            result.consecutiveFailures = consecutiveFailures;
            result.error = consecutiveFailures >= STATE_FAILURE_ERROR_THRESHOLD;
            return result;
        };
        const fail = (kind) => {
            consecutiveFailures += 1;
            paused = true;
            result.stop = 'failure';
            result.kind = kind;
            return finish();
        };

        try {
            const floors = await callSafely(deps.getFloors);
            const floorsError = validateFloors(floors);
            if (floorsError) return fail(floorsError);

            const first = await readContext();
            if (typeof first === 'string') return fail(first);
            const interval = first.config.analysisInterval ?? ANALYSIS_INTERVAL.default;
            const plan = planStateAnalysisWindow({
                floors,
                progress: first.progress,
                interval,
                force,
            });
            if (!plan.ok) return fail(plan.reason);
            result.start = plan.start;
            if (!plan.due) {
                result.stop = 'nothing_pending';
                return finish();
            }
            result.progressMismatch = plan.mismatch;

            const needed = force ? 1 : interval;
            for (let start = plan.start; floors.length - start >= needed; start += interval) {
                const window = { start, end: Math.min(start + interval, floors.length) - 1 };
                // Roster and blocks may have moved on since the last window.
                const context = start === plan.start ? first : await readContext();
                if (typeof context === 'string') return fail(context);
                const outcome = await analyzeWindow(context, floors, window);
                if (outcome.ok) {
                    consecutiveFailures = 0;
                    paused = false;
                    result.ran += 1;
                    result.end = window.end;
                    result.estimated = result.estimated || outcome.estimated === true;
                    continue;
                }
                if (outcome.discarded) {
                    // Not a failure: the same floors are read again next time.
                    result.discarded += 1;
                    result.stop = 'discarded';
                    result.kind = outcome.reason;
                    break;
                }
                if (outcome.kind === 'count_unavailable' || outcome.kind === 'request_too_large') {
                    // An unmet prerequisite, not a failed analysis: nothing was
                    // sent, so it counts toward no threshold.
                    result.stop = 'unavailable';
                    result.kind = outcome.kind;
                    break;
                }
                return fail(outcome.kind);
            }
        } catch {
            return fail('runner_failed');
        }
        return finish();
    }

    return {
        run,
        status() {
            return {
                running,
                consecutiveFailures,
                error: consecutiveFailures >= STATE_FAILURE_ERROR_THRESHOLD,
                paused,
            };
        },
    };
}
