'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { createStMock } = require('./helpers/st-mock.js');

let B;
let C;
let V;
let S;

before(async () => {
    B = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'budget.mjs')).href);
    C = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'compression.mjs')).href);
    V = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'visibility.mjs')).href);
    S = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'source-identity.mjs')).href);
});

async function buildIdentity(message, messageid, isGroup = false) {
    const result = await S.buildSourceIdentity({
        messageid,
        text: message.mes,
        isUser: message.is_user === true,
        isGroup,
        npc: isGroup ? message.original_avatar ?? null : undefined,
    });
    assert.equal(result.ok, true);
    return result.source;
}

async function buildMessageViews(chat) {
    const views = [];
    for (let messageid = 0; messageid < chat.length; messageid += 1) {
        const source = await buildIdentity(chat[messageid], messageid);
        views.push({
            messageid,
            hash: source.hash,
            role: source.role,
            npc: source.npc,
            is_system: chat[messageid].is_system === true,
        });
    }
    return views;
}

function storyChat(count) {
    const st = createStMock();
    for (let index = 0; index < count; index += 1) {
        if (index % 2 === 0) {
            st.chat.push({
                name: 'You',
                is_user: true,
                is_system: false,
                mes: `第${index}楼`,
                extra: {},
                send_date: 1,
            });
        } else {
            st.addAssistantMessage(`第${index}楼`);
        }
    }
    return st;
}

test('automatic compression plans floors, batches, hides via ST, reads back and scans valid entries', async () => {
    const st = storyChat(20);
    const messageIds = st.chat.map((_, index) => index);
    const floorTokens = 3000;
    const plan = B.planCompression({
        fixedTokens: 20000,
        messages: messageIds.map((messageid) => ({ messageid, tokens: floorTokens })),
        recallReserve: 3000,
        draftTokens: 512,
        contextTokenBudget: 70000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 45000,
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.triggered, true);
    assert.equal(plan.keepCount, 7);
    assert.equal(plan.compressCount, 13);
    assert.deepEqual(plan.compressMessageIds, messageIds.slice(0, 13));

    const ordered = C.orderCompressionCandidates({
        floors: plan.compressMessageIds.map((messageid) => ({ messageid, tokens: floorTokens })),
        protectedMessageIds: [messageIds[messageIds.length - 1]],
    });
    assert.equal(ordered.ok, true);
    const batches = C.planCompressionBatches({
        units: ordered.units,
        requestTokenBudget: 65536,
        fixedRequestTokens: 50000,
        outputReserveTokens: 2048,
        maxBatches: 5,
    });
    assert.equal(batches.ok, true);
    assert.equal(batches.batches.length, 4);
    assert.deepEqual(batches.remaining, []);

    const entries = [];
    for (let batchIndex = 0; batchIndex < batches.batches.length; batchIndex += 1) {
        const batch = batches.batches[batchIndex];
        const sources = [];
        for (const messageid of batch.messageids) {
            const identity = await buildIdentity(st.chat[messageid], messageid);
            sources.push({ ...identity, hiddenByMemory: false });
        }
        const entry = {
            id: `${batchIndex + 1}-1`,
            batchId: batchIndex + 1,
            rev: 1,
            status: 'ok',
            sources,
        };
        const ranges = V.planHideRanges(batch.messageids).ranges;
        for (const range of ranges) {
            await st.hideChatMessageRange(range.start, range.end, false);
        }
        const readback = new Map(batch.messageids.map((messageid) => (
            [messageid, st.chat[messageid].is_system === true]
        )));
        const applied = V.applyHideReadback(entry, readback);
        assert.equal(applied.ok, true);
        assert.equal(applied.allHidden, true);
        entries.push(applied.entry);
    }

    for (let index = 0; index < 20; index += 1) {
        assert.equal(st.chat[index].is_system, index < 13);
    }
    assert.equal(V.filterVisibleStoryMessages(st.chat).messages.length, 7);
    assert.ok(st.saveCount >= 4);

    const messages = await buildMessageViews(st.chat);
    const scan = V.planVisibilityScan({ entries, messages });
    assert.equal(scan.ok, true);
    assert.deepEqual(scan.validEntryIds.sort(), entries.map((entry) => entry.id).sort());
    assert.equal(scan.staleEntries.length, 0);
    assert.equal(scan.markHiddenByMemory.length, 0);
    assert.equal(scan.relocated.length, 0);

    // Editing a summarized floor marks the entry stale and unhides its sources.
    st.chat[2].mes = '第2楼-改';
    const editedMessages = await buildMessageViews(st.chat);
    const firstEntry = entries[0];
    const identities = [];
    for (const source of firstEntry.sources) {
        identities.push(await buildIdentity(st.chat[source.messageid], source.messageid));
    }
    const stale = V.markEntryStale(firstEntry, identities);
    assert.equal(stale.ok, true);
    assert.equal(stale.entry.status, 'stale');
    assert.equal(stale.entry.rev, 2);
    assert.equal(stale.entry.sources.every((source) => source.hiddenByMemory === false), true);
    for (const range of V.planHideRanges(firstEntry.sources.map((source) => source.messageid)).ranges) {
        await st.hideChatMessageRange(range.start, range.end, true);
    }
    for (const source of firstEntry.sources) {
        assert.equal(st.chat[source.messageid].is_system, false);
    }
    assert.equal(editedMessages.length, 20);
});

test('deletion relocation, ambiguous insertion, missing source and user unhide drive ST actions', async () => {
    const st = storyChat(6);
    const originalViews = await buildMessageViews(st.chat);

    // Deleting an earlier floor shifts later sources by a unique negative offset.
    const relocationSources = [2, 3].map((messageid) => ({
        messageid,
        hash: originalViews[messageid].hash,
        role: originalViews[messageid].role,
        npc: originalViews[messageid].npc,
        hiddenByMemory: true,
    }));
    const relocationEntry = {
        id: 'reloc',
        batchId: 1,
        rev: 1,
        status: 'ok',
        sources: relocationSources,
    };
    await st.deleteMessage(0);
    const shiftedViews = await buildMessageViews(st.chat);
    const relocated = V.classifyEntrySources(relocationEntry, shiftedViews);
    assert.equal(relocated.ok, true);
    assert.equal(relocated.kind, 'relocated');
    assert.equal(relocated.shift, -1);
    assert.deepEqual(relocated.mapping, [1, 2]);

    // Inserting a duplicate inside the range is ambiguous, never auto-relocated.
    const entryForAmbiguous = {
        id: 'amb',
        batchId: 1,
        rev: 1,
        status: 'ok',
        sources: [originalViews[2], originalViews[3]].map((view) => ({
            ...view,
            hiddenByMemory: true,
        })),
    };
    const insertionChat = storyChat(6).chat;
    insertionChat.splice(2, 0, { ...insertionChat[3], mes: insertionChat[3].mes });
    const insertionViews = await buildMessageViews(insertionChat);
    const ambiguous = V.classifyEntrySources(entryForAmbiguous, insertionViews);
    assert.equal(ambiguous.kind, 'ambiguous');

    // Deleting a compressed source makes the entry missing; survivor source is unhidden by identity search.
    const missingSt = storyChat(5);
    const missingViews = await buildMessageViews(missingSt.chat);
    const missingEntry = {
        id: 'miss',
        batchId: 1,
        rev: 1,
        status: 'ok',
        sources: [1, 2].map((messageid) => ({ ...missingViews[messageid], hiddenByMemory: true })),
    };
    await missingSt.hideChatMessageRange(1, 2, false);
    await missingSt.deleteMessage(1);
    const afterDelete = await buildMessageViews(missingSt.chat);
    const missing = V.classifyEntrySources(missingEntry, afterDelete);
    assert.equal(missing.kind, 'missing');
    const survivor = missingEntry.sources[1];
    const survivorNow = afterDelete.find((view) => (
        view.hash === survivor.hash && view.role === survivor.role && view.npc === survivor.npc
    ));
    assert.ok(survivorNow);
    await missingSt.hideChatMessageRange(survivorNow.messageid, survivorNow.messageid, true);
    assert.equal(missingSt.chat[survivorNow.messageid].is_system, false);

    // User-unhidden source marks entry stale and reports remaining hidden sources to unhide.
    const unhideSt = storyChat(5);
    const unhideViews = await buildMessageViews(unhideSt.chat);
    const unhideEntry = {
        id: 'unhide',
        batchId: 1,
        rev: 1,
        status: 'ok',
        sources: [2, 3].map((messageid) => ({ ...unhideViews[messageid], hiddenByMemory: true })),
    };
    await unhideSt.hideChatMessageRange(2, 3, false);
    await unhideSt.hideChatMessageRange(2, 2, true);
    const scan = V.planVisibilityScan({
        entries: [unhideEntry],
        messages: await buildMessageViews(unhideSt.chat),
    });
    assert.equal(scan.ok, true);
    assert.deepEqual(scan.staleEntries, [{ entryId: 'unhide', unhideMessageIds: [3] }]);
    await unhideSt.hideChatMessageRange(3, 3, true);
    assert.equal(unhideSt.chat[3].is_system, false);
});

test('reload classification with mock chat proposes rebind or orphan', async () => {
    const st = storyChat(8);
    const views = await buildMessageViews(st.chat);
    const reload = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'reload.mjs')).href);
    const closeEntry = {
        id: 'r1',
        status: 'ok',
        rev: 1,
        sources: [{ ...views[5], messageid: 0 }],
    };
    const classified = reload.classifyReloadEntry(closeEntry, views);
    assert.equal(classified.kind, 'stale');
    assert.equal(classified.needsConfirm, true);
    assert.deepEqual(classified.mapping, [5]);
});
