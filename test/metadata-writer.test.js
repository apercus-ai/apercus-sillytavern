'use strict';

// ui/memory/metadata-writer.mjs: the single persistence entry for the two
// memory namespaces. Tests use a stub request and a mutable stub ST context;
// they do not stand for a real SillyTavern or server acceptance.

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let MW;
let MS;

before(async () => {
    const load = (file) => import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', file)).href);
    [MW, MS] = await Promise.all([load('metadata-writer.mjs'), load('memory-store.mjs')]);
});

function tick() {
    return new Promise((resolve) => setImmediate(resolve));
}

async function settle(rounds = 8) {
    for (let index = 0; index < rounds; index += 1) await tick();
}

async function waitFor(predicate, attempts = 200) {
    for (let index = 0; index < attempts; index += 1) {
        if (predicate()) return;
        await tick();
    }
    throw new Error('waitFor_timeout');
}

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

function makeWorld(options = {}) {
    const world = {
        metadata: options.metadata ?? {},
        chatId: options.chatId ?? 'chat-1',
        groupId: options.groupId ?? null,
        characterId: options.characterId ?? 0,
        characters: options.characters ?? [{ avatar: 'alice.png', name: 'Alice' }],
        chat: options.chat ?? [{ mes: 'hello', is_user: false }],
        context() {
            return {
                chatMetadata: world.metadata,
                chat: world.chat,
                chatId: world.chatId,
                groupId: world.groupId,
                characterId: world.characterId,
                characters: world.characters,
            };
        },
    };
    return world;
}

function makeWriter(world, options = {}) {
    const requests = [];
    const reloads = [];
    const respond = options.respond || ((payload, index) => ({
        ok: true,
        status: 200,
        json: {
            ok: true,
            integrity: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        },
    }));
    const writer = MW.createMetadataWriter({
        owner: options.owner ?? {},
        getContext: () => world.context(),
        request: async (payload) => {
            requests.push(payload);
            const result = await respond(payload, requests.length);
            if (result instanceof Error) throw result;
            return result;
        },
        reloadChat: async () => {
            reloads.push({ chatId: world.chatId, groupId: world.groupId });
            if (typeof options.reload === 'function') await options.reload();
        },
        getLoadEpoch: options.getLoadEpoch,
        uuid: options.uuid,
    });
    return { writer, requests, reloads };
}

function memoryUpdate(value) {
    return {
        namespaces: ['apercus_memory'],
        apply(draft) {
            draft.apercus_memory = draft.apercus_memory || { schema: 1, epoch: 0, nextBatchId: 1 };
            draft.apercus_memory.marker = value;
            return { ok: true };
        },
    };
}

test('resolveMetadataTarget freezes single avatarUrl and group chatId', () => {
    assert.deepEqual(
        MW.resolveMetadataTarget({
            chatId: 'chat-1',
            characterId: 0,
            characters: [{ avatar: 'alice' }],
            chat: [],
        }).target,
        { kind: 'single', avatarUrl: 'alice.png', chatId: 'chat-1' },
    );
    assert.deepEqual(
        MW.resolveMetadataTarget({
            chatId: 'chat-1',
            characterId: 0,
            characters: [{ avatar: 'alice.png' }],
        }).target,
        { kind: 'single', avatarUrl: 'alice.png', chatId: 'chat-1' },
    );
    assert.deepEqual(
        MW.resolveMetadataTarget({
            chatId: 'group-1',
            groupId: 'group-1',
            characterId: 3,
            characters: [{ avatar: 'alice.png' }],
        }).target,
        { kind: 'group', chatId: 'group-1' },
    );
    assert.equal(MW.resolveMetadataTarget({ chatId: 'chat-1', characterId: 0, characters: [] }), null);
    assert.equal(MW.resolveMetadataTarget({ characterId: 0, characters: [{ avatar: 'alice.png' }] }), null);
});

test('queue serializes read-modify-write per chat and pairs each snapshot slug with its own patch', async () => {
    const world = makeWorld({
        metadata: { apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1 } },
    });
    const firstGate = deferred();
    const applyCalls = [];
    let requestCalls = 0;
    const payloads = [];
    const observed = MW.createMetadataWriter({
        owner: {},
        getContext: () => world.context(),
        uuid: () => '00000000-0000-4000-8000-000000000001',
        request: async (payload) => {
            payloads.push(structuredClone(payload));
            requestCalls += 1;
            if (requestCalls === 1) {
                await firstGate.promise;
                return { ok: true, status: 200, json: { ok: true, integrity: 'uuid-first' } };
            }
            return { ok: true, status: 200, json: { ok: true, integrity: 'uuid-second' } };
        },
    });

    const first = observed.update({
        namespaces: ['apercus_memory'],
        apply: (draft) => {
            applyCalls.push('first');
            draft.apercus_memory.a = 1;
            return { ok: true };
        },
    });
    const second = observed.update({
        namespaces: ['apercus_memory'],
        apply: (draft) => {
            applyCalls.push(`second:${draft.apercus_memory.a}:${draft.apercus_memory.b}`);
            draft.apercus_memory.b = 2;
            return { ok: true };
        },
    });
    await waitFor(() => requestCalls === 1);
    assert.deepEqual(applyCalls, ['first'], 'the second apply waits for the first request');
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].initialize, true);
    assert.equal(payloads[0].expectedIntegrity, '00000000-0000-4000-8000-000000000001');
    // Nothing is committed while the first request is pending.
    assert.equal(world.metadata.apercus_memory.a, undefined);
    assert.equal(world.metadata.integrity, undefined);
    assert.equal(world.metadata.apercus_memory.b, undefined);

    firstGate.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.ok, true);
    assert.equal(secondResult.ok, true);
    assert.deepEqual(applyCalls, ['first', 'second:1:undefined']);
    assert.equal(payloads.length, 2);
    assert.equal(payloads[1].initialize, false, 'a route-returned slug switches initialize off');
    assert.equal(payloads[1].expectedIntegrity, 'uuid-first');
    assert.deepEqual(payloads[1].patch.apercus_memory, {
        schema: 1,
        epoch: 0,
        nextBatchId: 1,
        a: 1,
        b: 2,
    });
    assert.equal(world.metadata.integrity, 'uuid-second');
    assert.equal(world.metadata.apercus_memory.a, 1);
    assert.equal(world.metadata.apercus_memory.b, 2);
});

test('queue key includes groupId|chatId so another group chat is not blocked', async () => {
    const world = makeWorld({
        metadata: { apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1 } },
        groupId: 'group-1',
        chatId: 'shared-chat',
    });
    const firstGate = deferred();
    let requestCalls = 0;
    const payloads = [];
    const writer = MW.createMetadataWriter({
        owner: {},
        getContext: () => world.context(),
        request: async (payload) => {
            payloads.push(payload);
            requestCalls += 1;
            if (requestCalls === 1) {
                await firstGate.promise;
                return { ok: true, status: 200, json: { ok: true, integrity: 'group-1-slug' } };
            }
            return { ok: true, status: 200, json: { ok: true, integrity: 'group-2-slug' } };
        },
    });
    const first = writer.update(memoryUpdate('group-1'));
    await waitFor(() => requestCalls === 1);
    world.groupId = 'group-2';
    const second = writer.update(memoryUpdate('group-2'));
    assert.equal(await second.then((result) => result.ok), true, 'second group runs while first is pending');
    assert.equal(payloads.length, 2);
    assert.equal(payloads[1].target.kind, 'group');
    assert.equal(payloads[1].target.chatId, 'shared-chat');
    assert.equal(world.metadata.apercus_memory.marker, 'group-2');
    assert.equal(world.metadata.integrity, 'group-2-slug');
    firstGate.resolve();
    const firstResult = await first;
    assert.equal(firstResult.discarded, true);
    assert.equal(world.metadata.apercus_memory.marker, 'group-2');
    assert.equal(world.metadata.integrity, 'group-2-slug');
});

test('concurrent live memory entries change during apply discards the draft without POST', async () => {
    const world = makeWorld({
        metadata: {
            integrity: 'slug-start',
            apercus_memory: {
                schema: 1,
                epoch: 0,
                nextBatchId: 1,
                value: 'old',
                entries: [],
            },
        },
    });
    const applyStarted = deferred();
    const applyGate = deferred();
    const { writer, requests, reloads } = makeWriter(world, {
        respond: () => ({ ok: true, status: 200, json: { ok: true, integrity: 'slug-next' } }),
    });
    const pending = writer.update({
        namespaces: ['apercus_memory'],
        apply: async (draft) => {
            applyStarted.resolve();
            await applyGate.promise;
            draft.apercus_memory.entries = [{ id: '1-1' }];
            draft.apercus_memory.value = 'from-old-snapshot';
            return { ok: true };
        },
    });
    await applyStarted.promise;
    // A concurrent scan/analysis write commits newer entries and token while
    // this operation's async apply is still running.
    world.metadata.integrity = 'slug-newer';
    world.metadata.apercus_memory.entries = [{ id: '2-1', s: 'newer' }];
    world.metadata.apercus_memory.value = 'live-newer';
    applyGate.resolve();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.applied, false);
    assert.equal(result.conflict, true);
    assert.equal(result.localConflict, true);
    assert.equal(result.reason, 'metadata_conflict');
    assert.equal(result.reloaded, true);
    assert.equal(requests.length, 0, 'stale draft must not be sent');
    assert.equal(reloads.length, 1);
    assert.deepEqual(world.metadata.apercus_memory.entries, [{ id: '2-1', s: 'newer' }]);
    assert.equal(world.metadata.apercus_memory.value, 'live-newer');
    assert.equal(world.metadata.integrity, 'slug-newer');
});

test('concurrent state roster change during apply discards memory patch without POST', async () => {
    const world = makeWorld({
        metadata: {
            integrity: 'slug-start',
            apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1, entries: [] },
            apercus_state: {
                schema: 1,
                config: { enabled: true },
                characters: [{ id: 'aaaaaaaa', name: 'Alice', aliases: [] }],
            },
        },
    });
    const applyStarted = deferred();
    const applyGate = deferred();
    const { writer, requests, reloads } = makeWriter(world);
    const pending = writer.update({
        namespaces: ['apercus_memory'],
        apply: async (draft) => {
            applyStarted.resolve();
            await applyGate.promise;
            draft.apercus_memory.entries = [{ id: '1-1' }];
            return { ok: true };
        },
    });
    await applyStarted.promise;
    world.metadata.apercus_state.characters.push({
        id: 'bbbbbbbb',
        name: 'Bob',
        aliases: [],
    });
    applyGate.resolve();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.localConflict, true);
    assert.equal(result.reason, 'metadata_conflict');
    assert.equal(result.reloaded, true);
    assert.equal(requests.length, 0);
    assert.equal(reloads.length, 1);
    assert.deepEqual(world.metadata.apercus_memory.entries, []);
    assert.deepEqual(world.metadata.apercus_state.characters.map((item) => item.name), ['Alice', 'Bob']);
});

test('cached route slug with emptied live integrity conflicts locally and reloads without POST', async () => {
    const world = makeWorld({
        metadata: {
            integrity: 'direct-slug',
            apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1 },
        },
    });
    const { writer, requests, reloads } = makeWriter(world);
    const first = await writer.update(memoryUpdate(1));
    assert.equal(first.ok, true);
    assert.equal(requests.length, 1);
    assert.equal(world.metadata.integrity, '00000000-0000-4000-8000-000000000001');

    world.metadata.integrity = '';
    const conflict = await writer.update(memoryUpdate(2));
    assert.equal(conflict.ok, false);
    assert.equal(conflict.applied, false);
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.localConflict, true);
    assert.equal(conflict.reason, 'metadata_conflict');
    assert.equal(conflict.reloaded, true);
    assert.equal(requests.length, 1, 'must not send initialize:false with empty expectedIntegrity');
    assert.equal(reloads.length, 1);
    assert.equal(world.metadata.apercus_memory.marker, 1);

    world.metadata.integrity = 'restored-slug';
    const retried = await writer.update(memoryUpdate(3));
    assert.equal(retried.ok, true);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].initialize, true, 'local conflict cleared the cached route slug');
    assert.equal(requests[1].expectedIntegrity, 'restored-slug');
});

test('initialize rules follow route-returned slugs per chat and clear on 409 without retry', async () => {
    let requestIndex = 0;
    const world = makeWorld({
        metadata: {
            integrity: 'direct-slug',
            apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1 },
        },
    });
    const { writer, requests, reloads } = makeWriter(world, {
        respond: () => {
            requestIndex += 1;
            if (requestIndex === 4) {
                return {
                    ok: false,
                    status: 409,
                    json: { error: { code: 'metadata_conflict' } },
                };
            }
            return {
                ok: true,
                status: 200,
                json: { ok: true, integrity: `route-${requestIndex}` },
            };
        },
    });

    const first = await writer.update(memoryUpdate(1));
    assert.equal(first.ok, true);
    assert.equal(requests[0].initialize, true);
    assert.equal(requests[0].expectedIntegrity, 'direct-slug');

    const second = await writer.update(memoryUpdate(2));
    assert.equal(second.ok, true);
    assert.equal(requests[1].initialize, false);
    assert.equal(requests[1].expectedIntegrity, 'route-1');

    // Another chat starts with its own route-slug absence.
    world.chatId = 'chat-2';
    world.metadata = {
        integrity: 'direct-slug-2',
        apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1 },
    };
    const third = await writer.update(memoryUpdate(3));
    assert.equal(third.ok, true);
    assert.equal(requests[2].initialize, true);
    assert.equal(requests[2].expectedIntegrity, 'direct-slug-2');

    // A 409 clears the cache for the matching current chat, reloads once and
    // never retries the request automatically.
    const conflict = await writer.update(memoryUpdate(4));
    assert.equal(conflict.ok, false);
    assert.equal(conflict.applied, false);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.reason, 'metadata_conflict');
    assert.equal(conflict.reloaded, true);
    assert.equal(requests.length, 4, 'no automatic retry after 409');
    assert.equal(reloads.length, 1);
    assert.deepEqual(reloads[0], { chatId: 'chat-2', groupId: null });
    // The live memory was not changed by the failed write.
    assert.equal(world.metadata.apercus_memory.marker, 3);
    assert.equal(world.metadata.integrity, 'route-3');

    const afterConflict = await writer.update(memoryUpdate(5));
    assert.equal(afterConflict.ok, true);
    assert.equal(requests[4].initialize, true, '409 cleared the route slug cache');
    assert.equal(requests[4].expectedIntegrity, 'route-3');
});

test('409 does not reload when the chat target or load epoch changed while the request was in flight', async () => {
    const world = makeWorld({
        metadata: { apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1 } },
    });
    let requestCount = 0;
    const { writer, requests, reloads } = makeWriter(world, {
        respond: async () => {
            requestCount += 1;
            world.chatId = 'chat-other';
            world.metadata = { apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1 } };
            return { ok: false, status: 409, json: { error: { code: 'metadata_conflict' } } };
        },
    });
    const result = await writer.update(memoryUpdate(1));
    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal(result.conflict, true);
    assert.equal(result.reloaded, false);
    assert.equal(reloads.length, 0);
    assert.equal(requests.length, 1);
    assert.equal(requestCount, 1);
});

test('409 reload runs outside the queue so reload-triggered chat-reset writes do not deadlock', { timeout: 2000 }, async () => {
    const world = makeWorld({
        metadata: {
            integrity: 'direct-slug',
            apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1 },
        },
    });
    let writer;
    let reloadWrite = null;
    const { writer: created, requests, reloads } = makeWriter(world, {
        respond: (payload, index) => {
            if (index === 1) {
                // The server's disk changed while ST's in-memory header did not.
                world.metadata.integrity = 'disk-newer';
                return {
                    ok: false,
                    status: 409,
                    json: { error: { code: 'metadata_conflict' } },
                };
            }
            return {
                ok: true,
                status: 200,
                json: { ok: true, integrity: `route-${index}` },
            };
        },
        reload: async () => {
            // ST reload emits CHAT_CHANGED/CHAT_LOADED and awaits listeners;
            // the runtime's chat-reset handler writes on this same writer.
            reloadWrite = await writer.update(memoryUpdate('during-reload'));
        },
    });
    writer = created;
    const conflict = await writer.update(memoryUpdate(1));
    assert.equal(conflict.ok, false);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.reason, 'metadata_conflict');
    assert.equal(conflict.reloaded, true);
    assert.equal(reloads.length, 1);
    assert.equal(reloadWrite.ok, true);
    assert.equal(reloadWrite.applied, true);
    assert.equal(requests.length, 2, 'the 409 itself is not retried');
    assert.equal(requests[1].patch.apercus_memory.marker, 'during-reload');
    assert.equal(world.metadata.integrity, 'route-2');
});

test('success atomically commits patched namespaces and integrity; invalid responses change nothing', async () => {
    const world = makeWorld({
        metadata: {
            apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1, marker: 'before' },
            apercus_state: { schema: 1, epoch: 0, blocks: {}, history: [] },
        },
    });
    const writeBoth = {
        namespaces: ['apercus_memory', 'apercus_state'],
        apply(draft) {
            draft.apercus_memory.marker = 'after';
            draft.apercus_state.epoch = 7;
            return { ok: true };
        },
    };
    const okBox = makeWriter(world, {
        respond: () => ({ ok: true, status: 200, json: { ok: true, integrity: 'done-slug' } }),
    });
    const ok = await okBox.writer.update(writeBoth);
    assert.equal(ok.ok, true);
    assert.equal(ok.applied, true);
    assert.equal(ok.integrity, 'done-slug');
    assert.equal(world.metadata.integrity, 'done-slug');
    assert.equal(world.metadata.apercus_memory.marker, 'after');
    assert.equal(world.metadata.apercus_state.epoch, 7);

    for (const response of [
        { ok: false, status: 500, json: { error: { code: 'metadata_write_failed' } } },
        { ok: true, status: 200, json: { ok: true } },
        { ok: false, status: 0, json: null },
        new Error('network'),
    ]) {
        const snapshot = structuredClone(world.metadata);
        const box = makeWriter(world, { respond: () => response });
        const result = await box.writer.update(writeBoth);
        assert.equal(result.ok, false);
        assert.equal(result.applied, false);
        assert.deepEqual(world.metadata, snapshot);
    }

    // A failing apply mutates only its draft and never reaches the route.
    const applySnapshot = structuredClone(world.metadata);
    const noRequest = makeWriter(world, {
        respond: () => {
            throw new Error('must not send');
        },
    });
    const aborted = await noRequest.writer.update({
        namespaces: ['apercus_memory'],
        apply(draft) {
            draft.apercus_memory.marker = 'wrong';
            return { ok: false, reason: 'apply_failed' };
        },
    });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.applied, false);
    assert.equal(aborted.reason, 'apply_failed');
    assert.equal(noRequest.requests.length, 0);
    assert.deepEqual(world.metadata, applySnapshot);
});

test('late 200 response is discarded after chat switch, character switch, group change or load epoch', async () => {
    async function runScenario(mutateDuringRequest) {
        const world = makeWorld({
            metadata: { apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1, marker: 'before' } },
        });
        const requestStarted = deferred();
        const gate = deferred();
        const { writer, requests } = makeWriter(world, {
            respond: async () => {
                requestStarted.resolve();
                await gate.promise;
                return { ok: true, status: 200, json: { ok: true, integrity: 'late-slug' } };
            },
        });
        const pending = writer.update(memoryUpdate('late'));
        await requestStarted.promise;
        const oldMetadata = world.metadata;
        mutateDuringRequest(world, writer, oldMetadata);
        gate.resolve();
        const result = await pending;
        assert.equal(requests.length, 1);
        assert.equal(result.ok, false);
        assert.equal(result.applied, false);
        assert.equal(result.discarded, true);
        assert.equal(result.status, 200);
        assert.equal(result.reason, 'context_changed');
        assert.equal(world.metadata.integrity, undefined);
        if (world.metadata === oldMetadata) {
            assert.equal(world.metadata.apercus_memory.marker, 'before');
        } else {
            assert.equal(world.metadata.apercus_memory.marker, 'new');
        }
        return { world, oldMetadata };
    }

    // Chat switch: neither the old metadata nor the new chat's metadata changes.
    const chatSwitch = await runScenario((world, writer, oldMetadata) => {
        world.chatId = 'chat-2';
        world.chat = [{ mes: 'other' }];
        world.metadata = { apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1, marker: 'new' } };
    });
    assert.equal(chatSwitch.oldMetadata.apercus_memory.marker, 'before');
    assert.equal(chatSwitch.oldMetadata.integrity, undefined);

    // Character switch on the same chat: target/characterId mismatch discards.
    await runScenario((world) => {
        world.characters = [
            { avatar: 'alice.png', name: 'Alice' },
            { avatar: 'alice.png', name: 'Alice clone' },
        ];
        world.characterId = 1;
    });

    // Group switch on the same chatId: groupId mismatch discards.
    const groupWorld = makeWorld({
        metadata: { apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1, marker: 'before' } },
        groupId: 'group-1',
        chatId: 'shared-chat',
    });
    const groupGate = deferred();
    const groupStarted = deferred();
    const groupRequests = [];
    let groupReload = 0;
    const groupWriter = MW.createMetadataWriter({
        owner: {},
        getContext: () => groupWorld.context(),
        request: async (payload) => {
            groupRequests.push(payload);
            groupStarted.resolve();
            await groupGate.promise;
            return { ok: true, status: 200, json: { ok: true, integrity: 'late-group' } };
        },
        reloadChat: async () => { groupReload += 1; },
    });
    const groupPending = groupWriter.update(memoryUpdate('late-group'));
    await groupStarted.promise;
    groupWorld.groupId = 'group-2';
    groupGate.resolve();
    const groupResult = await groupPending;
    assert.equal(groupResult.discarded, true);
    assert.equal(groupWorld.metadata.integrity, undefined);
    assert.equal(groupWorld.metadata.apercus_memory.marker, 'before');
    assert.equal(groupRequests.length, 1);
    assert.equal(groupReload, 0);

    // Load epoch bump while the same target is current: discard.
    const epochWorld = makeWorld({
        metadata: { apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1, marker: 'before' } },
    });
    const epochGate = deferred();
    const epochStarted = deferred();
    const epochWriter = MW.createMetadataWriter({
        owner: {},
        getContext: () => epochWorld.context(),
        request: async () => {
            epochStarted.resolve();
            await epochGate.promise;
            return { ok: true, status: 200, json: { ok: true, integrity: 'late-epoch' } };
        },
        reloadChat: async () => {},
    });
    const epochPending = epochWriter.update(memoryUpdate('late-epoch'));
    await epochStarted.promise;
    epochWriter.noteChatLoaded();
    epochGate.resolve();
    const epochResult = await epochPending;
    assert.equal(epochResult.discarded, true);
    assert.equal(epochWorld.metadata.integrity, undefined);
    assert.equal(epochWorld.metadata.apercus_memory.marker, 'before');
});

test('pre-request context change aborts the queued write without applying or sending', async () => {
    const world = makeWorld({
        metadata: { apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1 } },
    });
    let releaseFirst;
    let requests = 0;
    const { writer } = makeWriter(world, {
        respond: async () => {
            requests += 1;
            if (requests === 1) await new Promise((resolve) => { releaseFirst = resolve; });
            return { ok: true, status: 200, json: { ok: true, integrity: `slug-${requests}` } };
        },
    });
    let secondApply = 0;
    const first = writer.update(memoryUpdate('first'));
    await waitFor(() => typeof releaseFirst === 'function');
    const second = writer.update({
        namespaces: ['apercus_memory'],
        apply(draft) {
            secondApply += 1;
            draft.apercus_memory.marker = 'second';
            return { ok: true };
        },
    });
    world.chatId = 'chat-2';
    releaseFirst();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.discarded, true);
    assert.equal(secondResult.ok, false);
    assert.equal(secondResult.applied, false);
    assert.equal(secondResult.reason, 'context_changed');
    assert.equal(secondApply, 0);
    assert.equal(requests, 1);
});

test('queued expectedBase mismatch is a local metadata_conflict with reload and no POST', async () => {
    const world = makeWorld({
        metadata: {
            integrity: 'slug-start',
            apercus_memory: {
                schema: 1,
                epoch: 0,
                nextBatchId: 1,
                marker: 'before',
                characters: [{ id: 'a1', name: 'Alice', aliases: [], alwaysInject: false }],
            },
        },
    });
    const firstStarted = deferred();
    const firstGate = deferred();
    const { writer, requests, reloads } = makeWriter(world, {
        respond: async (payload, index) => {
            if (index === 1) {
                firstStarted.resolve();
                await firstGate.promise;
            }
            return { ok: true, status: 200, json: { ok: true, integrity: 'slug-' + index } };
        },
    });
    const first = writer.update(memoryUpdate('first'));
    await firstStarted.promise;
    // Captured while the first queued write was still in flight, so the first
    // commit moves the live namespace before this operation reaches apply.
    const expectedBase = {
        apercus_memory: structuredClone(world.metadata.apercus_memory),
        apercus_state: undefined,
    };
    let secondApply = 0;
    const second = writer.update({
        namespaces: ['apercus_memory'],
        expectedBase,
        apply(draft) {
            secondApply += 1;
            draft.apercus_memory.marker = 'second';
            return { ok: true };
        },
    });
    // Mutating the caller's object after submission must not move the guard.
    expectedBase.apercus_memory.marker = 'tampered';
    firstGate.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.ok, true);
    assert.equal(firstResult.applied, true);
    assert.equal(secondResult.ok, false);
    assert.equal(secondResult.applied, false);
    assert.equal(secondResult.status, 409);
    assert.equal(secondResult.conflict, true);
    assert.equal(secondResult.localConflict, true);
    assert.equal(secondResult.reason, 'metadata_conflict');
    assert.equal(secondApply, 0, 'apply does not run on a stale base');
    assert.equal(requests.length, 1, 'the stale operation never POSTs');
    assert.equal(reloads.length, 1, 'the matching current chat is reloaded once');
    assert.equal(world.metadata.apercus_memory.marker, 'first');
    assert.equal(world.metadata.integrity, 'slug-1');
});

test('expectedBase covers both namespaces and accepts the caller snapshot when unchanged', async () => {
    const world = makeWorld({
        metadata: {
            integrity: 'slug-start',
            apercus_memory: { schema: 1, epoch: 0, nextBatchId: 1, marker: 'memory' },
            apercus_state: { epoch: 0, blocks: { a: { rev: 1 } } },
        },
    });
    const { writer, requests, reloads } = makeWriter(world);
    const expectedBase = {
        apercus_memory: structuredClone(world.metadata.apercus_memory),
        apercus_state: structuredClone(world.metadata.apercus_state),
    };
    const pending = writer.update({
        namespaces: ['apercus_memory'],
        expectedBase,
        apply(draft) {
            draft.apercus_memory.marker = 'accepted';
            return { ok: true };
        },
    });
    expectedBase.apercus_memory.marker = 'tampered-after-submit';
    const accepted = await pending;
    assert.equal(accepted.ok, true);
    assert.equal(accepted.applied, true);
    assert.equal(requests.length, 1);
    assert.equal(world.metadata.apercus_memory.marker, 'accepted');

    const staleStateBase = {
        apercus_memory: structuredClone(world.metadata.apercus_memory),
        apercus_state: structuredClone(world.metadata.apercus_state),
    };
    world.metadata.apercus_state.blocks.a.rev = 2;
    const stale = await writer.update({
        namespaces: ['apercus_memory'],
        expectedBase: staleStateBase,
        apply(draft) {
            draft.apercus_memory.marker = 'must_not_apply';
            return { ok: true };
        },
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.localConflict, true);
    assert.equal(stale.reason, 'metadata_conflict');
    assert.equal(requests.length, 1, 'a changed state namespace also blocks a memory patch');
    assert.equal(reloads.length, 1);
    assert.equal(world.metadata.apercus_memory.marker, 'accepted');
});

test('all runtime memory metadata write paths go through the metadata route, not saveMetadata', () => {
    const root = path.join(__dirname, '..', 'ui');
    for (const relative of [
        'index.js',
        'state-panel.mjs',
        'memory/feature.mjs',
        'memory/compression-flow.mjs',
    ]) {
        const source = fs.readFileSync(path.join(root, relative), 'utf8');
        assert.equal(source.includes('saveMetadata'), false, `${relative} must not call saveMetadata`);
    }
    const index = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    assert.equal(index.includes("request('/memory/metadata'"), true);
    assert.equal(index.includes('createMetadataWriter'), true);
    assert.equal(index.includes('metadataWriter: ensureMetadataWriter()'), true);
    assert.equal(index.includes('saveSettings: persistSettings'), true);
    const profile = fs.readFileSync(path.join(root, 'profile-panel.mjs'), 'utf8');
    assert.equal(profile.includes('/memory/metadata'), false);
    assert.equal(profile.includes('metadata-writer'), false);
    // The pure memory store exposes the small helper the compression writer uses.
    assert.equal(typeof MS.writeNextBatchId, 'function');
});
