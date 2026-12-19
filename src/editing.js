// Message editing across tabs: a message being edited in a tab shows "Being edited in another tab" everywhere
// else, but never blocks anyone. The first save wins: other open edits of that message close, and each of
// those tabs gets its typed text back on request. Edits made while offline are applied again after reconnecting.
import { script, st } from './st.js';
import { state, log, toast, sleep } from './state.js';
import * as socket from './socket.js';

const POLL_MS = 300;

/** The message being edited in this tab, as last seen: { id, base } (base = text when the edit began). */
let current = null;
let reopening = false;
let reopeningSince = 0;
let ticking = false;

state.locks = [];
state.offlineEdits = [];
state.offlineReloaded = false;

// ------------------------------------------------------------------ reading the edit UI

function editingNow() {
    // Runs several times a second, so it must stay cheap even with thousands of messages on screen:
    // look for the edit box first (a single lookup) and only then check that message's buttons.
    for (const box of document.querySelectorAll('#chat .mes .edit_textarea')) {
        const el = $(box).closest('.mes');
        if (!el.length || !el.find('.mes_edit_buttons:visible').length) continue;
        const id = Number(el.attr('mesid'));
        if (Number.isFinite(id)) return { id, el };
    }
    return null;
}

/** Snapshot of the edit in progress in this tab (id, typed text, text before editing), or null. */
export function captureEdit() {
    const editing = editingNow();
    if (!editing) return null;
    const text = String(editing.el.find('.edit_textarea').val() ?? '');
    const base = current?.id === editing.id ? current.base : String(st.chat[editing.id]?.mes ?? '');
    return { id: editing.id, text, base };
}

/** Closes the edit box without saving, the same way the cancel button does. */
export function closeEdit(id) {
    $(`#chat .mes[mesid="${id}"] .mes_edit_cancel`).first().trigger('click');
}

/** Opens a message for editing again and puts the given text back into the box. */
export async function reopenEdit(id, text) {
    const mes = $(`#chat .mes[mesid="${id}"]`);
    if (!mes.length) return false;
    mes.find('.mes_edit').first().trigger('click');
    for (let i = 0; i < 10; i++) {
        await sleep(60);
        const box = mes.find('.edit_textarea');
        if (box.length) {
            box.val(text).trigger('input');
            return true;
        }
    }
    return false;
}

// ------------------------------------------------------------------ notices

function copyText(text) {
    try {
        navigator.clipboard?.writeText(text);
        toast('success', 'Copied your text.', 'Live Tab Sync', { timeOut: 2000 });
    } catch { /* ignore */ }
}

function noticeRestore(id, text, why) {
    toast('warning', `${why} Click here to put your text back into the edit box.`, 'Live Tab Sync', {
        timeOut: 0, extendedTimeOut: 0, closeButton: true, preventDuplicates: false,
        onclick: () => { reopenEdit(id, text); },
    });
}

export function noticeCopy(text, why) {
    toast('warning', `${why} Click here to copy your unsaved text.`, 'Live Tab Sync', {
        timeOut: 0, extendedTimeOut: 0, closeButton: true, preventDuplicates: false,
        onclick: () => copyText(text),
    });
}

// ------------------------------------------------------------------ patches and reloads

/** Call before applying a change from another tab. Closes our edit box (if any) and remembers it. */
export function beforePatch() {
    const captured = captureEdit();
    if (captured) {
        reopening = true;
        reopeningSince = Date.now();
        closeEdit(captured.id);
    }
    return captured;
}

/**
 * Call after the change was applied and rendered. Edits on messages the change didn't touch carry on;
 * an edit on a message that was deleted or changed is closed and the text is kept for the user.
 */
export async function afterPatch(captured, start, deleteCount, items) {
    if (!captured) return;
    try {
        const { id } = captured;
        let fate = 'same';
        let newId = id;
        if (id >= start + deleteCount) newId = id + items.length - deleteCount;
        else if (id >= start) fate = deleteCount === items.length ? 'changed' : 'deleted';
        if (fate === 'changed' && String(items[id - start]?.mes ?? '') === captured.base) fate = 'same'; // e.g. only a setting changed

        if (fate === 'same') {
            current = { id: newId, base: captured.base };
            await reopenEdit(newId, captured.text);
            return;
        }
        socket.send({ t: 'edit.unlock', mesId: id });
        current = null;
        if (fate === 'deleted') {
            noticeCopy(captured.text, 'The message you were editing was deleted in another tab.');
        } else if (captured.text === captured.base) {
            // Nothing typed yet: just show the new version.
        } else {
            noticeRestore(id, captured.text, 'The message you were editing was changed in another tab.');
        }
    } finally {
        reopening = false;
    }
}

/** Call after the chat was reloaded from the server (the edit box was closed by the reload). */
export async function afterReload(captured) {
    if (!captured) return;
    try {
        const message = st.chat[captured.id];
        if (message && String(message.mes ?? '') === captured.base) {
            current = { id: captured.id, base: captured.base };
            await reopenEdit(captured.id, captured.text);
            return;
        }
        socket.send({ t: 'edit.unlock', mesId: captured.id });
        current = null;
        if (!message) noticeCopy(captured.text, 'The message you were editing is no longer in this chat.');
        else if (captured.text !== captured.base) noticeRestore(captured.id, captured.text, 'The message you were editing changed while this tab was out of date.');
    } finally {
        reopening = false;
    }
}

export function holdPolling() {
    reopening = true;
    reopeningSince = Date.now();
}

// ------------------------------------------------------------------ the soft lock

function applyLockMarks() {
    const mine = state.tabId;
    const wanted = new Map((state.locks ?? []).filter(l => l.tabId !== mine).map(l => [l.mesId, l.label]));
    document.querySelectorAll('#chat .mes.lts-locked').forEach((el) => {
        if (!wanted.has(Number(el.getAttribute('mesid')))) {
            el.classList.remove('lts-locked');
            el.removeAttribute('data-lts-badge');
        }
    });
    for (const [id, label] of wanted) {
        const el = document.querySelector(`#chat .mes[mesid="${id}"]`);
        if (el && !el.classList.contains('lts-locked')) {
            el.classList.add('lts-locked');
            el.setAttribute('data-lts-badge', `Being edited in another tab${label ? ` (${label})` : ''}`);
        }
    }
}

async function tryLock(id) {
    if (!state.connected || !state.room?.joined) return; // offline: edit freely, handled on reconnect
    const reply = await socket.request({ t: 'edit.lock', mesId: id }, 2500);
    if (reply && reply.ok === false && reply.reason === 'held' && current?.id === id && !warnedHeld.has(id)) {
        // Not blocked: both tabs may edit; whoever saves first sets the message and the other edit closes.
        warnedHeld.add(id);
        const who = reply.by?.label ? ` (${reply.by.label})` : '';
        toast('info', `This message is also being edited in another tab${who}. The first save wins; if the other tab saves first, this edit closes and your text is offered back.`, 'Live Tab Sync', { timeOut: 7000 });
    }
}

/** Messages we already warned about for the edit currently open (so reconnects don't repeat it). */
const warnedHeld = new Set();

async function tick() {
    // Safety net: if whatever was handling a change never finished, don't leave editing locks dead.
    if (reopening && Date.now() - reopeningSince > 15_000) reopening = false;
    if (ticking || reopening) return;
    ticking = true;
    try {
        const editing = editingNow();
        const id = editing?.id ?? null;
        if ((current?.id ?? null) !== id) {
            if (current) {
                socket.send({ t: 'edit.unlock', mesId: current.id });
                bases.delete(current.id); // the edit ended, so its starting text no longer applies
            }
            warnedHeld.clear();
            if (id !== null) {
                current = { id, base: String(st.chat[id]?.mes ?? '') };
                bases.set(id, current.base);
                await tryLock(id);
            } else {
                current = null;
            }
        }
        applyLockMarks();
    } catch (error) {
        log.debug('edit watcher failed', error);
    } finally {
        ticking = false;
    }
}

socket.on('edit.locks', (msg) => {
    if (state.room?.local !== msg.room) return;
    state.locks = msg.locks ?? [];
    // The other tab stopped editing the message we're still editing: take the mark over, so others see it.
    if (current && !state.locks.some(l => l.mesId === current.id)) tryLock(current.id);
    applyLockMarks();
});

socket.on('joined', (msg) => {
    if (state.room?.local !== msg.room) return;
    state.locks = msg.locks ?? [];
    // Our own lock survives a short disconnect on the server; claim it again if the server forgot it.
    if (current && !state.locks.some(l => l.mesId === current.id && l.tabId === state.tabId)) tryLock(current.id);
    applyLockMarks();
});

socket.onDisconnect(() => {
    state.locks = [];
    applyLockMarks();
});

// ------------------------------------------------------------------ edits made while offline

/** Text of each message when its edit box was opened (to tell later whether anyone else changed it). */
const bases = new Map();

function identity(message) {
    return { sendDate: message.send_date ?? null, isUser: !!message.is_user, name: message.name ?? '' };
}

function sameMessage(message, who) {
    return !!message && (message.send_date ?? null) === who.sendDate && !!message.is_user === who.isUser && (message.name ?? '') === who.name;
}

let applying = false;
let flushHook = null;

/** room.js registers how to reload the chat; used to retry edits that never got saved. */
export function setFlushHook(fn) {
    flushHook = fn;
}

/** A save of this room went through, so edits made so far are safe (saves carry the whole chat). */
export function confirmSaved(roomLocal) {
    if (state.offlineEdits.length) state.offlineEdits = state.offlineEdits.filter(e => e.room !== roomLocal);
}

function onMessageEdited(id) {
    if (state.replaying || applying) return;
    // Every edit is remembered until a save of this chat succeeds; if the save never happens (offline,
    // half-dead connection, rejected because another tab was busy) it is put back later.
    const message = st.chat[id];
    if (!message) return;
    const who = identity(message);
    const earlier = state.offlineEdits.find(e => sameMessage(message, e));
    const base = earlier ? earlier.base : (bases.get(id) ?? null);
    bases.delete(id);
    if (base === null) return;
    const record = { ...who, base, text: String(message.mes ?? ''), room: state.room?.local ?? null, at: Date.now() };
    if (earlier) Object.assign(earlier, record);
    else state.offlineEdits.push(record);
}

/** After reconnecting and reloading the chat: put back edits made offline if nobody else touched those messages. */
export async function applyOfflineEdits() {
    state.offlineReloaded = false;
    if (!state.offlineEdits.length) return;
    if (state.room?.busy) return; // another tab is generating; saving now would be refused. Retried later.
    const list = state.offlineEdits.splice(0);
    applying = true;
    let applied = 0;
    for (const edit of list) {
        const index = st.chat.findIndex(m => sameMessage(m, edit));
        const message = st.chat[index];
        if (!message) {
            noticeCopy(edit.text, 'A message you edited while offline is no longer in this chat.');
        } else if (message.mes === edit.text) {
            continue; // already there
        } else if (message.mes === edit.base) {
            message.mes = edit.text;
            script.updateMessageBlock(index, message);
            try { await st.eventSource.emit(st.eventTypes.MESSAGE_EDITED, index); } catch (error) { log.debug('MESSAGE_EDITED failed', error); }
            applied++;
        } else {
            noticeRestore(index, edit.text, 'A message you edited while offline was also changed elsewhere, so your edit was not applied.');
        }
    }
    applying = false;
    if (applied) {
        try { await script.saveChatConditional(); } catch (error) { log.warn('saving offline edits failed', error); }
        toast('success', `Applied ${applied} edit${applied === 1 ? '' : 's'} you made while offline.`);
    }
}

/** Edits that are still unsaved a few seconds later (and we're connected) get reloaded and re-applied. */
function retryUnsavedEdits() {
    if (!state.connected || !state.room?.joined || state.room.busy || st.isSendPress || state.offlineReloaded) return;
    const stale = state.offlineEdits.some(e => e.room === state.room.local && Date.now() - e.at > 5000);
    if (!stale) return;
    state.offlineReloaded = true;
    flushHook?.();
}

export function installEditing() {
    setInterval(tick, POLL_MS);
    setInterval(retryUnsavedEdits, 2000);
    st.eventSource.on(st.eventTypes.MESSAGE_EDITED, onMessageEdited);
}
