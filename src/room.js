import { script, st, powerUser, reasoning as reasoningModule, backgrounds } from './st.js';
import { state, settings, currentSpec, specKey, log, toast, sleep } from './state.js';
import * as socket from './socket.js';
import { emitSpectator, fire } from './api.js';
import { refreshAuthorsNoteUi, refreshDataBank } from './entities.js';
import { beforePatch, afterPatch, afterReload, applyOfflineEdits, setFlushHook } from './editing.js';
import * as inc from './inc-save.js';
import * as unsaved from './unsaved.js';

let pendingJoinCheck = false;
let renderScheduled = false;

// ------------------------------------------------------------------ joining

export function syncRoom(force = false, fresh = false) {
    if (!state.connected) return;
    const spec = currentSpec();
    const local = specKey(spec);
    if (!force && state.room && state.room.local === local) return;
    clearLive(false, 'left');
    if (!spec) {
        if (state.room) socket.send({ t: 'leave' });
        state.room = null;
        updateBusyUi();
        fire('room-changed', null);
        return;
    }
    // After a reconnect, remember the revision we had so we can tell whether we missed anything.
    const knownRev = !fresh && state.room?.local === local && state.room.rev > 0 ? state.room.rev : null;
    state.room = { spec, local, rev: 0, knownRev, joined: false, busy: null, members: 1, tabs: [] };
    socket.send({ t: 'join', room: spec });
}

export function startRoomWatch() {
    setInterval(() => {
        if (!state.connected || pendingJoinCheck) return;
        const local = specKey(currentSpec());
        if ((state.room?.local ?? '') !== local) syncRoom();
    }, 1000);
}

socket.on('joined', async (msg) => {
    const room = state.room;
    if (!room || room.local !== msg.room) return;
    // A reload is in progress: this reply describes the chat as it was before. The reload rejoins when it's done.
    if (resyncRunning) return;
    room.joined = true;
    room.pending = !!msg.pending;
    room.rev = msg.rev;
    if (typeof msg.size === 'number') room.size = msg.size;
    room.members = msg.members;
    room.busy = msg.op && msg.op.ownerTab !== state.tabId ? msg.op : null;
    if (msg.op && msg.op.ownerTab === state.tabId && !state.op) {
        // The server still lists this tab as running a generation that this tab no longer tracks (a release got lost
        // on the way). Give it back, or every other tab would stay locked out of this chat.
        socket.send({ t: 'lock.release', opId: msg.op.opId, force: true });
        room.busy = null;
    }
    updateBusyUi();

    const localCount = st.chat.length;
    const knownRev = room.knownRev;
    room.knownRev = null;
    let reload = null;
    if (typeof msg.count === 'number' && msg.count > localCount && !st.isSendPress) {
        // Reload once per distinct mismatch. If SillyTavern and the server count a chat differently
        // (for example a damaged line in the file), reloading again would only repeat forever.
        const mismatch = `${room.local}|${msg.count}|${localCount}`;
        if (state.behindTried !== mismatch) {
            state.behindTried = mismatch;
            log.debug(`joined with ${localCount} messages, server has ${msg.count}; reloading`);
            reload = 'behind';
        } else {
            log.warn(`Server counts ${msg.count} messages but SillyTavern loaded ${localCount}; not reloading again.`);
        }
    } else {
        state.behindTried = null;
    }
    if (!reload && knownRev !== null && msg.rev > knownRev && !st.isSendPress) {
        // Same number of messages, but something changed while we were disconnected (an edit, a swipe).
        log.debug(`missed changes while disconnected (rev ${knownRev} -> ${msg.rev}); reloading`);
        reload = 'missed';
    }
    let applyOffline = false;
    if (state.offlineEdits.length) {
        if (reload || !state.offlineReloaded) {
            // Edits made offline are put back after a fresh copy of the chat is loaded.
            state.offlineReloaded = true;
            reload = reload ?? 'offline-edits';
        } else {
            applyOffline = true;
        }
    }
    if (reload) {
        await resync(reload);
        return;
    }
    if (msg.live && room.busy) {
        beginLive({ messageId: msg.live.messageId, message: msg.live.message, opId: msg.op.opId, type: msg.live.type });
        applyLiveState({ mes: msg.live.mes, reasoning: msg.live.reasoning });
    }
    if (applyOffline) await applyOfflineEdits();
    if (msg.postprocess) {
        await runPostprocess(msg.postprocess.messageId, msg.room, { groupChain: !!msg.postprocess.groupChain });
    }
    fire('room-changed', { key: room.local });
    unsaved.restore();
});

// A reply left over from a closed tab or a stopped server is in the chat now.
socket.on('op.committed', (msg) => {
    if (state.room?.local === msg.room) state.room.pending = false;
});

socket.on('presence', (msg) => {
    if (state.room?.local !== msg.room) return;
    state.room.members = msg.members;
    state.room.tabs = msg.tabs ?? [];
    fire('presence', { members: msg.members, tabs: msg.tabs });
});

// ------------------------------------------------------------------ busy state

socket.on('room.busy', (msg) => {
    if (state.room?.local !== msg.room) return;
    state.room.busy = msg.op;
    updateBusyUi();
    fire('room-busy', msg.op);
    if (msg.op?.kind === 'generate') emitSpectator('GENERATION_STARTED', 'normal', { ltsReplay: true }, false);
});

socket.on('room.idle', (msg) => {
    if (state.room?.local !== msg.room) return;
    const wasBusy = !!state.room.busy;
    state.room.busy = null;
    if (state.live) clearLive(true, 'ended');
    updateBusyUi();
    fire('room-idle', { reason: msg.reason });
    if (wasBusy) emitSpectator('GENERATION_ENDED', st.chat.length);
});

socket.on('room.orphaned', (msg) => {
    if (state.room?.local !== msg.room) return;
    toast('info', 'The tab that started this reply has closed. The reply will keep going and be saved.');
});

socket.on('room.stopping', (msg) => {
    if (state.room?.local !== msg.room) return;
    if (state.live && state.live.opId === msg.opId) state.live.stopRequested = true;
    toast('info', 'Stopping…', 'Live Tab Sync', { timeOut: 1500 });
});

let busyUiActive = false;

/** Shows ST's "generating" UI (stop button, hidden swipes) in spectators without emitting events. */
export function updateBusyUi() {
    const busy = !!state.room?.busy && !state.op;
    document.body.classList.toggle('lts-spectating', busy);
    if (busy && !busyUiActive) {
        busyUiActive = true;
        try { script.deactivateSendButtons(); } catch { /* ignore */ }
    } else if (!busy && busyUiActive) {
        busyUiActive = false;
        if (!st.isSendPress && !st.streamingProcessor && !state.early) {
            // Mirror activateSendButtons() without hideStopButton()'s GENERATION_ENDED emit.
            $('#mes_stop').css({ display: 'none' });
            delete document.body.dataset.generating;
            refreshSwipes();
        }
    }
}

// ------------------------------------------------------------------ live stream (spectator)

function cloneMessage(message) {
    return message ? JSON.parse(JSON.stringify(message)) : null;
}

function isNearBottom() {
    const el = document.getElementById('chat');
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
}

export function beginLive({ messageId, message, opId, type = '' }) {
    if (!message) return;
    if (state.live) clearLive(false, 'replaced');
    const chat = st.chat;
    const atBottom = isNearBottom();
    const id = Math.min(Number(messageId), chat.length);
    const isNew = id >= chat.length;
    const original = isNew ? null : cloneMessage(chat[id]);
    const copy = cloneMessage(message);
    if (type !== 'continue' && copy.extra) {
        // A new reply or swipe: the thinking shown so far (and its time) belongs to the swipe being replaced.
        delete copy.extra.reasoning;
        delete copy.extra.reasoning_duration;
        delete copy.extra.reasoning_type;
        delete copy.extra.reasoning_display_text;
    }
    if (isNew) {
        chat.push(copy);
        script.addOneMessage(copy, { scroll: atBottom, forceId: chat.length - 1 });
    } else {
        chat[id] = copy;
        rerenderOne(id);
    }
    state.live = { opId, messageId: isNew ? chat.length - 1 : id, isNew, original, pending: null, type: String(type || ''), think: null, endReason: null, stopRequested: false };
    try { script.hideSwipeButtons(); } catch { /* ignore */ }
    fire('live-begin', { room: state.room?.local ?? null, messageId: state.live.messageId, opId, type: state.live.type });
}

export function applyLiveState({ mes, reasoning, think }) {
    const live = state.live;
    if (!live) return;
    live.pending = { mes, reasoning, think };
    if (renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(() => {
        renderScheduled = false;
        const current = state.live;
        if (!current || !current.pending) return;
        const { mes: text, reasoning: thoughts, think: reported } = current.pending;
        current.pending = null;
        const message = st.chat[current.messageId];
        if (!message) return;
        const atBottom = isNearBottom();
        message.mes = String(text ?? '');
        message.extra = message.extra || {};
        if (thoughts) message.extra.reasoning = thoughts;
        if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id)) message.swipes[message.swipe_id] = message.mes;
        const think = liveThink(current, reported, message);
        if (think && (think.state === 'done' || think.state === 'hidden') && Number.isFinite(think.ms)) message.extra.reasoning_duration = think.ms;
        else if (think?.state === 'thinking') delete message.extra.reasoning_duration;
        try {
            script.updateMessageBlock(current.messageId, message);
        } catch (error) {
            log.debug('updateMessageBlock failed', error);
        }
        showThinking(current.messageId, message, think);
        if (atBottom) script.scrollChatToBottom({ waitForFrame: true });
        fire('live-update', { room: state.room?.local ?? null, messageId: current.messageId, opId: current.opId });
        emitSpectator('STREAM_TOKEN_RECEIVED', message.mes);
    });
}

/**
 * Removes the spectator placeholder, restoring the saved state of the chat.
 * reason: why the preview ends here ('saved' when the saved reply replaces it, 'ended', 'replaced', 'reload', 'left').
 */
export function clearLive(render = true, reason = 'ended') {
    const live = state.live;
    if (!live) return;
    state.live = null;
    const chat = st.chat;
    let restored = false;
    if (live.isNew) {
        if (live.messageId === chat.length - 1) {
            chat.splice(live.messageId, 1);
            if (render) $(`#chat .mes[mesid="${live.messageId}"]`).remove();
        }
    } else if (live.original && chat[live.messageId]) {
        chat[live.messageId] = live.original;
        if (render) {
            rerenderOne(live.messageId);
            restored = true;
        }
    }
    if (render) refreshSwipes();
    const how = live.endReason ?? (live.stopRequested ? 'stopped' : null);
    const finalReason = reason === 'saved' || reason === 'ended' ? (how ?? (reason === 'saved' ? 'finished' : 'ended')) : reason;
    fire('live-end', { room: state.room?.local ?? null, messageId: live.messageId, opId: live.opId, reason: finalReason, saved: reason === 'saved' });
    if (restored) fire('message-rendered', { messageIds: [live.messageId], reason: 'restored' });
}

/**
 * The thinking status to show for the live reply: what the generating tab reported, or (from an older tab, or
 * a snapshot taken on joining) a guess: thinking while there is thinking text but no reply text yet.
 */
function liveThink(live, reported, message) {
    if (reported && typeof reported === 'object' && typeof reported.state === 'string') {
        live.think = { state: reported.state, ms: Number.isFinite(Number(reported.ms)) && reported.ms !== null ? Number(reported.ms) : null, at: Date.now() };
        return live.think;
    }
    if (live.think) return live.think;
    // SillyTavern shows "..." in a reply that has no text yet.
    const shown = String(message.mes ?? '').trim();
    if (live.type !== 'continue' && message.extra?.reasoning && (shown === '' || shown === '...' || shown === '…')) return { state: 'thinking', ms: null, at: Date.now() };
    return null;
}

/** Draws the thinking header the way the generating tab shows it, using SillyTavern's own reasoning display. */
function showThinking(messageId, message, think) {
    const Handler = reasoningModule?.ReasoningHandler;
    if (!think || typeof Handler !== 'function') return;
    if (!['thinking', 'done', 'hidden'].includes(think.state)) return;
    try {
        const handler = new Handler();
        handler.state = think.state;
        handler.type = message.extra?.reasoning_type ?? null;
        handler.reasoning = message.extra?.reasoning ?? '';
        handler.reasoningDisplayText = message.extra?.reasoning_display_text ?? null;
        if (Number.isFinite(think.ms)) {
            const end = think.at ?? Date.now();
            handler.startTime = new Date(end - think.ms);
            handler.endTime = think.state === 'thinking' ? null : new Date(end);
        }
        handler.updateDom(messageId);
    } catch (error) {
        log.debug('showing the thinking status failed', error);
    }
}

socket.on('stream.begin', (msg) => {
    if (state.room?.local !== msg.room || state.op?.opId === msg.opId) return;
    beginLive({ messageId: msg.messageId, message: msg.message, opId: msg.opId, type: msg.type });
});

socket.on('stream.state', (msg) => {
    if (state.room?.local !== msg.room || state.op?.opId === msg.opId) return;
    if (!state.live || state.live.opId !== msg.opId) return;
    applyLiveState(msg);
});

socket.on('stream.end', (msg) => {
    if (state.room?.local !== msg.room || !state.live || state.live.opId !== msg.opId) return;
    state.live.endReason = msg.stopped || state.live.stopRequested ? 'stopped' : 'finished';
});

// ------------------------------------------------------------------ patches

function rerenderOne(id) {
    const el = $(`#chat .mes[mesid="${id}"]`);
    if (!el.length || !st.chat[id]) return;
    try {
        // Update the existing element in place so SillyTavern's classes (last_mes, etc.) are kept.
        script.updateMessageElement(st.chat[id], { messageId: id, messageElement: el });
    } catch (error) {
        log.debug('rerenderOne failed, falling back', error);
        script.updateMessageBlock(id, st.chat[id]);
    }
}

function fixLastMessageClass() {
    const all = $('#chat .mes');
    all.removeClass('last_mes');
    all.last().addClass('last_mes');
}

function refreshSwipes() {
    fixLastMessageClass();
    try {
        if (state.room?.busy && !state.op) return;
        script.showSwipeButtons();
        script.refreshSwipeButtons?.(true, false);
    } catch { /* ignore */ }
}

function displayedRange() {
    const ids = $('#chat .mes').map((_, el) => Number(el.getAttribute('mesid'))).get().filter(Number.isFinite);
    if (!ids.length) return { first: 0, last: -1 };
    return { first: Math.min(...ids), last: Math.max(...ids) };
}

async function fullReprint() {
    try {
        await script.clearChat();
        await script.printMessages();
    } catch (error) {
        log.warn('reprint failed; reloading chat', error);
        await resync('reprint-failed');
    }
}

/**
 * The saved reply is about to replace its live preview. The preview's message stays on screen and is updated in
 * place, as in the tab that generated it, instead of being taken out and added again (which made the chat jump).
 */
function settleLive(msg) {
    const live = state.live;
    if (!live) return;
    const count = msg.items?.length ?? 0;
    const el = document.querySelector(`#chat .mes[mesid="${live.messageId}"]`);
    const covers = live.messageId >= msg.start && live.messageId < msg.start + count;
    const inPlace = live.isNew
        ? live.messageId === st.chat.length - 1 && msg.start + msg.deleteCount === live.messageId
        : msg.deleteCount === count;
    clearLive(!(el && covers && inPlace), 'saved');
}

async function rerenderChange(start, removed, inserted, oldLength) {
    const atBottom = isNearBottom();
    const chat = st.chat;
    const { first } = displayedRange();
    let ids = [];
    if (removed === inserted && inserted > 0) {
        for (let i = start; i < start + inserted; i++) {
            if (i >= first) {
                rerenderOne(i);
                ids.push(i);
            }
        }
    } else if (start >= first && start + removed === oldLength && chat.length - start <= 60) {
        // The end of the chat changed: update what is on screen, add what is new, remove what is gone.
        $('#chat .mes').filter((_, el) => Number(el.getAttribute('mesid')) >= chat.length).remove();
        for (let i = start; i < chat.length; i++) {
            if (document.querySelector(`#chat .mes[mesid="${i}"]`)) rerenderOne(i);
            else script.addOneMessage(chat[i], { forceId: i, scroll: false, showSwipes: false });
            ids.push(i);
        }
    } else if (start < first || chat.length - start > 60) {
        await fullReprint();
        ids = null;
    } else {
        $('#chat .mes').filter((_, el) => Number(el.getAttribute('mesid')) >= start).remove();
        for (let i = start; i < chat.length; i++) {
            script.addOneMessage(chat[i], { forceId: i, scroll: false, showSwipes: false });
            ids.push(i);
        }
    }
    refreshSwipes();
    if (atBottom && chat.length >= oldLength) script.scrollChatToBottom({ waitForFrame: true });
    return ids ?? displayedIds();
}

/**
 * Shows the chat's locked background (or the normal one if the lock was removed in another tab), the way
 * SillyTavern does when it opens a chat.
 */
function showChatBackground() {
    try {
        const url = st.chatMetadata?.custom_background || backgrounds.background_settings?.url;
        if (!url) return;
        $('#bg1').css('background-image', url);
        const event = script.event_types?.BACKGROUND_CHANGED;
        if (event) script.eventSource.emit(event, url);
    } catch (error) {
        log.debug('showing the chat background failed', error);
    }
}

/** The ids of the messages currently drawn in the chat. */
function displayedIds() {
    return $('#chat .mes').map((_, el) => Number(el.getAttribute('mesid'))).get().filter(Number.isFinite);
}

socket.on('chat.patch', async (msg) => {
    const room = state.room;
    if (!room || room.local !== msg.room) return;
    if (st.isSendPress && state.op) {
        // We own a generation in this room; a patch from elsewhere means our state is stale.
        log.warn('unexpected patch while owning an operation');
    }
    settleLive(msg);
    const editInProgress = beforePatch();
    const chat = st.chat;
    const oldLength = chat.length;
    const start = Math.min(msg.start, chat.length);
    let items;
    try {
        items = (msg.items ?? []).map(line => JSON.parse(line));
    } catch {
        await afterReload(editInProgress);
        await resync('bad-patch');
        return;
    }
    const removedMessages = chat.slice(start, start + msg.deleteCount);
    chat.splice(start, msg.deleteCount, ...items);
    room.rev = msg.rev;
    if (typeof msg.size === 'number') room.size = msg.size;
    inc.onPatch(room.local, msg);
    unsaved.noteChat(room.local);

    if (msg.header) {
        try {
            const header = JSON.parse(msg.header);
            if (header?.chat_metadata) {
                const before = st.chatMetadata ?? {};
                const oldBackground = before.custom_background;
                const oldDocuments = JSON.stringify(before.attachments ?? []);
                script.updateChatMetadata(header.chat_metadata, true);
                refreshAuthorsNoteUi();
                const after = st.chatMetadata ?? {};
                if (after.custom_background !== oldBackground) showChatBackground();
                if (JSON.stringify(after.attachments ?? []) !== oldDocuments) refreshDataBank();
            }
        } catch { /* ignore */ }
    }

    let renderFailed = false;
    let rendered = [];
    if (msg.deleteCount || items.length) {
        try {
            rendered = await rerenderChange(start, msg.deleteCount, items.length, oldLength);
        } catch (error) {
            log.warn('showing a change from another tab failed; reloading the chat', error);
            renderFailed = true;
        }
    }
    await afterPatch(editInProgress, start, msg.deleteCount, items);
    if (renderFailed) {
        await resync('render-failed');
        return;
    }
    fire('patch-applied', { start, deleteCount: msg.deleteCount, inserted: items.length, rev: msg.rev });
    if (rendered.length) fire('message-rendered', { messageIds: rendered, reason: 'change' });
    await emitPatchEvents(start, removedMessages, items);
});

async function emitPatchEvents(start, removed, inserted) {
    if (removed.length === inserted.length) {
        for (let i = 0; i < inserted.length; i++) {
            const id = start + i;
            const before = removed[i];
            const after = inserted[i];
            if (before && after && before.swipe_id !== after.swipe_id) await emitSpectator('MESSAGE_SWIPED', id);
            else await emitSpectator('MESSAGE_EDITED', id);
            await emitSpectator('MESSAGE_UPDATED', id);
        }
        return;
    }
    if (removed.length > inserted.length) {
        await emitSpectator('MESSAGE_DELETED', st.chat.length);
    }
    for (let i = 0; i < inserted.length; i++) {
        const id = start + i;
        const message = inserted[i];
        if (message?.is_user) {
            await emitSpectator('MESSAGE_SENT', id);
            await emitSpectator('USER_MESSAGE_RENDERED', id);
        } else {
            await emitSpectator('MESSAGE_RECEIVED', id, 'normal');
            await emitSpectator('CHARACTER_MESSAGE_RENDERED', id, 'normal');
        }
    }
}

socket.on('chat.reload', async (msg) => {
    if (state.room?.local !== msg.room) return;
    await resync(msg.reason || 'reload');
});

setFlushHook(() => resync('offline-edits'));

/** Reloads the current chat from disk (SillyTavern's own path) and rejoins. */
let resyncRunning = null;

export function resync(reason) {
    // A second request while one is running joins it; one that comes right after waits a moment instead of being lost.
    if (resyncRunning) return resyncRunning;
    resyncRunning = doResync(reason).finally(() => { resyncRunning = null; });
    return resyncRunning;
}

async function doResync(reason) {
    const wait = 500 - (Date.now() - state.lastResyncAt);
    if (wait > 0) await sleep(wait);
    state.lastResyncAt = Date.now();
    log.debug('resync', reason);
    // Never replace the chat under a reply this tab is generating: its text would have nowhere to go. While the
    // chat is still being reserved nothing has been added yet, so that is a good moment.
    const spot = specKey(currentSpec());
    // A finished reply is saved first too (if that save is refused, the reply is put back after the reload).
    const generating = () => st.isSendPress || state.op?.awaitSave || (st.streamingProcessor && !st.streamingProcessor.isFinished && !st.streamingProcessor.isStopped);
    for (let i = 0; i < 20 * 60 * 10 && generating(); i++) await sleep(100);
    for (let i = 0; i < 100 && script.isChatSaving; i++) await sleep(100);
    if (specKey(currentSpec()) !== spot) return; // another chat was opened meanwhile
    clearLive(false, 'reload');
    const editInProgress = beforePatch();
    if (reason !== 'denied') unsaved.captureLocal();
    pendingJoinCheck = true;
    state.reloading = true;
    try {
        await script.reloadCurrentChat();
    } catch (error) {
        log.warn('reloadCurrentChat failed', error);
    } finally {
        pendingJoinCheck = false;
        state.reloading = false;
    }
    await afterReload(editInProgress);
    syncRoom(true, true);
    fire('message-rendered', { messageIds: displayedIds(), reason: 'reload' });
}

// ------------------------------------------------------------------ post-processing

/** The tab that started a group reply chain is gone, so the remaining members won't reply by themselves. */
function offerGroupContinue() {
    toast('info', 'The tab that started this group reply closed before everyone had replied. If more members were meant to reply, click here to let them.', 'Live Tab Sync', {
        timeOut: 0, extendedTimeOut: 0, closeButton: true, preventDuplicates: true,
        onclick: () => {
            try {
                script.Generate('normal');
            } catch (error) {
                log.warn('could not continue the group chain', error);
            }
        },
    });
}

/**
 * With "Continue group chains automatically" on: once the chat is idle again, let the remaining members reply
 * in this tab (the one the server gave the finished reply to), as if the starting tab had carried on.
 */
async function continueGroupChain(roomLocal) {
    for (let i = 0; i < 100; i++) {
        if (state.room?.local !== roomLocal || !st.selectedGroup) return;
        if (!state.room?.busy && !st.isSendPress) break;
        await sleep(100);
    }
    if (state.room?.local !== roomLocal || state.room?.busy || st.isSendPress) {
        offerGroupContinue();
        return;
    }
    log.info('continuing the group chain automatically');
    toast('info', 'Continuing the group reply in this tab (the tab that started it closed).', 'Live Tab Sync', { timeOut: 5000 });
    try {
        script.Generate('normal');
    } catch (error) {
        log.warn('could not continue the group chain', error);
    }
}

export async function runPostprocess(messageId, roomLocal, options = {}) {
    const groupChain = !!(options.groupChain && st.selectedGroup);
    if (groupChain && !settings().autoContinueGroupChain) offerGroupContinue();
    try {
        await postprocess(messageId, roomLocal);
    } finally {
        if (groupChain && settings().autoContinueGroupChain) continueGroupChain(roomLocal);
    }
}

async function postprocess(messageId, roomLocal) {
    if (!settings().runMissedPostprocess) {
        socket.send({ t: 'postprocess.done', room: roomLocal });
        return;
    }
    for (let i = 0; i < 30 && !st.chat[messageId]; i++) await sleep(100);
    const message = st.chat[messageId];
    if (!message || message.is_user) {
        socket.send({ t: 'postprocess.done', room: roomLocal });
        return;
    }
    log.info(`running post-processing for message ${messageId}`);
    try {
        await st.eventSource.emit(st.eventTypes.MESSAGE_RECEIVED, messageId, 'normal');
        await st.eventSource.emit(st.eventTypes.CHARACTER_MESSAGE_RENDERED, messageId, 'normal');
    } catch (error) {
        log.warn('post-processing failed', error);
    }
    socket.send({ t: 'postprocess.done', room: roomLocal });
}

// ------------------------------------------------------------------ input gating

const GATED_SELECTORS = '#send_but, #mes_continue, #mes_impersonate, #option_regenerate, #option_continue, #option_impersonate, .swipe_right, .swipe_left';

export function installInputGating() {
    const isBlocked = () => !!state.room?.busy && !state.op && state.connected;
    const notify = () => toast('info', 'Another tab is busy in this chat. Wait for it to finish or press Stop.', 'Live Tab Sync', { timeOut: 2500 });

    window.addEventListener('click', (event) => {
        if (!isBlocked()) return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target) return;
        if (target.closest('#mes_stop')) {
            event.preventDefault();
            event.stopImmediatePropagation();
            const opId = state.room?.busy?.opId;
            if (opId) socket.send({ t: 'stop', opId });
            return;
        }
        if (target.closest(GATED_SELECTORS)) {
            event.preventDefault();
            event.stopImmediatePropagation();
            notify();
        }
    }, true);

    window.addEventListener('keydown', (event) => {
        if (!isBlocked() || event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target?.id !== 'send_textarea') return;
        // send_on_enter: 0 = auto (desktop sends), 1 = always, 2 = never
        const mode = Number(powerUser.power_user?.send_on_enter ?? 0);
        const mobile = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
        if (mode === 2 || (mode === 0 && mobile)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        notify();
    }, true);
}
