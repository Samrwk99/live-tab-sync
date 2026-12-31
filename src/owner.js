import { script, st } from './st.js';
import { state, settings, currentSpec, specKey, log, toast, sleep } from './state.js';
import * as socket from './socket.js';
import { fire } from './api.js';
import { resync, updateBusyUi } from './room.js';
import { forget } from './unsaved.js';

const MAIN_TYPES = new Set(['normal', 'swipe', 'regenerate', 'continue', 'impersonate', 'group', 'first_message', '']);
let relayTimer = null;
let relayTrail = null;
let lastRelayAt = 0;
const RELAY_GAP_MS = 40;
let doneTimer = null;
let denied = null;

/** The type of the generation SillyTavern is about to request, set when its prompt is ready. */
let armedType = null;
let currentType = '';
/** Background ("quiet") generations started while a reply is being prepared end with the same event as a reply. */
let quietAt = 0;
let quietPreparing = false;

/** How long to wait for the lock. A very busy server answers late; SillyTavern waits for it anyway. */
const LOCK_WAIT_MS = 8_000;
/** After the reply is on screen, how long to keep the chat reserved for a save that doesn't come. */
const SAVE_WAIT_MS = 20_000;
/** How long preparing a prompt may look idle (extensions at work) before the chat is given back. */
const PREPARE_IDLE_MS = 20_000;

/** The generation the next generate request belongs to, if it should go through the plugin. */
export function consumeArm(bodyType) {
    if (bodyType && !MAIN_TYPES.has(String(bodyType))) return null;
    // Background generations running at the same time can blur which prompt was ready; the request's own type decides.
    if (armedType === null && !(bodyType && state.op?.preparing)) return null;
    const type = armedType ?? currentType;
    armedType = null;
    if (type === 'impersonate') return null;
    const s = settings();
    return {
        op: state.op,
        type,
        // Enough for the plugin to reserve the chat itself if the reservation got lost on a very slow server.
        lock: { room: currentSpec(), kind: 'generate', genType: st.isGroupGenerating ? 'group' : type, policy: s.ownerClosePolicy, maxMinutes: Number(s.maxMinutes) || 10, instance: state.instance, target: replyTarget(type) },
    };
}

/** Where the coming reply goes: a new message at the end, or into the last one. */
function replyTarget(type) {
    const into = type === 'swipe' || type === 'continue';
    return { messageId: Math.max(st.chat.length - (into ? 1 : 0), 0), type };
}

/** The generate request was sent (or answered) through the plugin as this operation. */
export function requestSent(opId, genType) {
    clearEarly();
    if (!state.op && opId) startOp(opId, genType);
    if (state.op) state.op.preparing = false;
}

/** The reply started arriving through the plugin: it is safe once a save of the chat went through after it. */
export function replyStarted() {
    if (state.op) state.op.awaitSave = true;
}

export function dropOp() {
    if (!state.op) return;
    clearInterval(relayTimer);
    clearInterval(doneTimer);
    relayTimer = null;
    doneTimer = null;
    state.op = null;
}

/** A save of the chat went through. */
export function chatSaved(roomLocal) {
    const op = state.op;
    if (!op || op.room !== roomLocal) return;
    const sp = st.streamingProcessor;
    if (sp && !sp.isFinished && !sp.isStopped) return; // saved while the reply is still being written
    if (op.preparing) return;
    op.awaitSave = false;
    setTimeout(settle, 120);
}

/** Another tab turned out to be busy only when the reply was requested. */
export function deny(text = '') {
    if (!denied) denied = { at: Date.now(), text };
}

// ------------------------------------------------------------------ the first moment after pressing Send

/**
 * SillyTavern swaps Send for Stop only after it has checked the server, and Live Tab Sync first reserves the chat.
 * On a busy server that takes noticeable time, so the swap is made at once here. Everything that ends a generation
 * swaps back through SillyTavern's own code.
 */
function showEarly(type, options, dryRun) {
    if (dryRun) return;
    if (type === 'quiet') {
        quietPreparing = true;
        return;
    }
    if (!options?.ltsReplay) currentType = String(type || 'normal');
    if (options?.ltsReplay || !state.active) return;
    state.early = null;
    if (script.online_status === 'no_connection' || !currentSpec() || state.room?.busy) return;
    const typed = String($('#send_textarea').val() ?? '');
    if (!['swipe', 'regenerate'].includes(currentType) && typed.trimStart().startsWith('/')) return; // a command, not a message
    if (document.body.dataset.generating === 'true') return;
    const early = { at: Date.now(), stopped: false };
    state.early = early;
    try { script.deactivateSendButtons(); } catch (error) { log.debug('showing Stop early failed', error); }
    setTimeout(() => {
        // Nothing came of it and nobody swapped the buttons back.
        if (state.early !== early) return;
        state.early = null;
        if (!st.isSendPress && !st.streamingProcessor && !st.isGroupGenerating) script.activateSendButtons?.();
    }, 60_000);
}

function clearEarly() {
    state.early = null;
}

/**
 * True if Stop was pressed while this reply was still being prepared. SillyTavern can miss that: counting tokens
 * in the background replaces the very object Stop acts on.
 */
export function stoppedWhilePreparing() {
    if (!state.early?.stopped) return false;
    clearEarly();
    return true;
}

export function deniedGeneration() {
    if (!denied) return false;
    if (Date.now() - denied.at > 60_000) {
        denied = null;
        return false;
    }
    return true;
}

export function generationMeta(type = '') {
    const oai = st.oai ?? {};
    return {
        mainApi: st.mainApi,
        source: oai.chat_completion_source,
        showThoughts: !!oai.show_thoughts,
        type: type || (state.op?.genType ?? ''),
        name: st.name2,
    };
}

/** Resolves once test() is true or the time is up. */
async function waitFor(test, ms) {
    const until = Date.now() + ms;
    while (!test() && Date.now() < until) await sleep(50);
    return test();
}

function startOp(opId, genType) {
    state.op = {
        opId, room: specKey(currentSpec()), genType, startedAt: Date.now(), preparing: true, preparingAt: Date.now(), awaitSave: false,
        sp: null, seq: 0, lastMes: null, lastReasoning: null, lastThink: null, ended: false,
    };
    denied = null;
    if (state.room) state.room.busy = null;
    updateBusyUi();
    startRelay();
    startDoneWatch();
    fire('role-changed', 'owner');
}

async function acquire(genType, kind = 'generate') {
    const stopped = () => !!state.early?.stopped;
    // The connection dropped a moment ago (busy server, changed network): it's usually back right away.
    if (!state.connected && Date.now() - state.lastConnectedAt < 60_000) {
        socket.reconnectNow();
        await waitFor(() => state.connected || stopped(), 3000);
    }
    if (!state.connected) return;
    const spec = currentSpec();
    if (!spec) return;
    if (state.op && state.op.room !== specKey(spec)) await release('other-chat');
    if (state.op) {
        state.op.preparing = true;
        state.op.preparingAt = Date.now();
        // SillyTavern announces the generation before it announces that it is a group chain, so tell the server late.
        if (genType === 'group' && !state.op.group) {
            state.op.group = true;
            socket.send({ t: 'op.group', opId: state.op.opId });
        } else {
            state.op.genType = genType || state.op.genType;
        }
        return; // re-entrant (group members, tool calls, auto-continue)
    }
    const s = settings();
    const asked = { over: false };
    const request = socket.request({
        t: 'lock.acquire',
        room: spec,
        kind,
        genType,
        policy: s.ownerClosePolicy,
        maxMinutes: Number(s.maxMinutes) || 10,
    }, LOCK_WAIT_MS, (late) => { asked.late = late; onLate(late); });
    const text = String($('#send_textarea').val() ?? '');
    const onLate = (late) => {
        if (late?.t !== 'lock.granted' || !late.opId || late.opId === state.op?.opId) return;
        // Granted after we stopped waiting. Still useful while the prompt is being prepared, otherwise handed back.
        if (!state.op && armedType === null && specKey(currentSpec()) === specKey(spec) && isGenerating()) startOp(late.opId, genType);
        else socket.send({ t: 'lock.release', opId: late.opId, force: true });
    };
    let reply = null;
    const answered = request.then(value => { reply = value; asked.over = true; });
    // Carries on the moment the answer is in (normally a few ms); the polling only notices Stop or a lost connection.
    await Promise.race([answered, waitFor(() => asked.over || stopped() || !state.connected, LOCK_WAIT_MS + 500)]);
    if (!asked.over) {
        request.then(onLate);
        return;
    }
    if (!reply) {
        log.warn('no answer to the lock request yet; the plugin reserves the chat when the reply is requested');
        return;
    }
    if (reply.t === 'lock.granted') {
        startOp(reply.opId, genType);
        // A reload of the chat that was already running would otherwise replace it while the message is being added.
        if (state.reloading && !st.isSendPress) await waitFor(() => !state.reloading || stopped(), 15_000);
        return;
    }
    denied = { at: Date.now(), text };
    toast('warning', 'Another tab is already busy in this chat. Your request was not sent.');
}

async function release(reason) {
    const op = state.op;
    if (!op) return;
    clearInterval(relayTimer);
    clearInterval(doneTimer);
    relayTimer = null;
    doneTimer = null;
    tickRelay(true);
    state.op = null;
    socket.send({ t: 'lock.release', opId: op.opId, force: true });
    log.debug('released op', op.opId, reason);
    fire('role-changed', 'idle');
}

function isGenerating() {
    const sp = st.streamingProcessor;
    return !!(st.isSendPress
        || document.body.dataset.generating === 'true'
        || (sp && !sp.isFinished && !sp.isStopped)
        || st.isGroupGenerating);
}

function startDoneWatch() {
    clearInterval(doneTimer);
    let idleTicks = 0;
    doneTimer = setInterval(() => {
        const op = state.op;
        if (!op) return clearInterval(doneTimer);
        if (isGenerating() || Date.now() - op.startedAt < 1500 || script.isChatSaving) {
            idleTicks = 0;
            return;
        }
        idleTicks++;
        const wait = op.awaitSave ? SAVE_WAIT_MS : op.preparing ? PREPARE_IDLE_MS : 1500;
        if (idleTicks * 500 >= wait) release('idle');
    }, 500);
}

/** Gives the chat back as soon as the reply is finished and saved. */
function settle() {
    const op = state.op;
    if (!op || op.preparing || op.awaitSave || isGenerating() || script.isChatSaving) return;
    release('ended');
}

// ------------------------------------------------------------------ relay (owner -> spectators)

function startRelay() {
    clearInterval(relayTimer);
    relayTimer = setInterval(() => tickRelay(false), 60);
}

/**
 * Called on every streamed token. Browsers slow timers in background tabs (to once a second or less), so the
 * interval above alone made other tabs lag while the generating tab was hidden. New text arriving from the
 * network isn't slowed, and neither are message-channel tasks: the relay is queued as one, so it runs right
 * after SillyTavern has put the new text into the message. At most one send per RELAY_GAP_MS.
 */
const relayChannel = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
let relayQueued = false;
if (relayChannel) {
    relayChannel.port1.onmessage = () => {
        relayQueued = false;
        lastRelayAt = performance.now();
        tickRelay(false);
    };
}

function relayOnToken() {
    if (!state.op) return;
    const now = performance.now();
    if (now - lastRelayAt >= RELAY_GAP_MS && !relayQueued && relayChannel) {
        relayQueued = true;
        relayChannel.port2.postMessage(0);
        return;
    }
    // Text that arrives within the gap is sent by the next token or, at the latest, by the interval.
    if (!relayTrail) {
        relayTrail = setTimeout(() => {
            relayTrail = null;
            lastRelayAt = performance.now();
            tickRelay(false);
        }, RELAY_GAP_MS);
    }
}

/**
 * Lets the reply this tab is generating carry on without this tab: the plugin finishes and saves it
 * (another tab or a background task parses it). Used when the chat is closed from another tab.
 * Returns the operation id, or null if this tab wasn't generating.
 */
export function detachOp() {
    const op = state.op;
    if (!op) return null;
    op.detached = true;
    clearInterval(relayTimer);
    clearInterval(doneTimer);
    clearTimeout(relayTrail);
    relayTimer = null;
    doneTimer = null;
    relayTrail = null;
    state.op = null;
    log.info('reply continues without this tab', op.opId);
    fire('role-changed', 'idle');
    return op.opId;
}

/**
 * Whether the model is thinking, done thinking or not thinking, and for how long so far (milliseconds).
 * A length of time rather than a clock time, so tabs on devices with different clocks agree.
 */
function thinkInfo(handler) {
    const stateName = String(handler?.state ?? 'none');
    const start = handler?.startTime instanceof Date ? handler.startTime.getTime() : null;
    const end = handler?.endTime instanceof Date ? handler.endTime.getTime() : null;
    const ms = start === null ? null : Math.max(0, (end ?? Date.now()) - start);
    return { state: stateName, ms };
}

function tickRelay(final) {
    const op = state.op;
    if (!op) {
        // The op ended some other way (e.g. a fallback to plain generation): stop polling.
        clearInterval(relayTimer);
        relayTimer = null;
        return;
    }
    const sp = st.streamingProcessor;
    if (!sp || sp.type === 'impersonate' || !(sp.messageId >= 0)) return;
    const message = st.chat[sp.messageId];
    if (!message) return;
    if (op.sp !== sp) {
        op.sp = sp;
        op.lastMes = null;
        op.lastReasoning = null;
        op.lastThink = null;
        socket.send({
            t: 'stream.begin',
            opId: op.opId,
            messageId: sp.messageId,
            type: sp.type,
            message: JSON.parse(JSON.stringify(message)),
        });
    }
    const reasoning = sp.reasoningHandler?.reasoning ?? message.extra?.reasoning ?? '';
    const think = thinkInfo(sp.reasoningHandler);
    if (message.mes !== op.lastMes || reasoning !== op.lastReasoning || think.state !== op.lastThink) {
        op.lastMes = message.mes;
        op.lastReasoning = reasoning;
        op.lastThink = think.state;
        socket.send({ t: 'stream.state', opId: op.opId, seq: ++op.seq, mes: message.mes, reasoning, think });
    }
    if ((sp.isFinished || sp.isStopped || final) && !op.ended) {
        op.ended = true;
        socket.send({ t: 'stream.end', opId: op.opId, stopped: !!sp.isStopped });
    }
    if (!sp.isFinished && !sp.isStopped) op.ended = false;
}

// ------------------------------------------------------------------ listeners

export function installOwnerListeners() {
    const es = st.eventSource;
    const ev = st.eventTypes;

    if (typeof es.makeFirst === 'function') es.makeFirst(ev.GENERATION_STARTED, showEarly);
    else es.on(ev.GENERATION_STARTED, showEarly);

    // Stop pressed before SillyTavern can act on it: carried out as soon as it can.
    window.addEventListener('click', (event) => {
        if (state.early && event.target instanceof Element && event.target.closest('#mes_stop')) state.early.stopped = true;
    }, true);
    const stopIfAsked = (_type, _options, dryRun) => {
        if (dryRun || !state.early?.stopped) return;
        try { script.stopGeneration(); } catch (error) { log.warn('stopGeneration failed', error); }
    };
    if (ev.GENERATION_AFTER_COMMANDS) {
        if (typeof es.makeFirst === 'function') es.makeFirst(ev.GENERATION_AFTER_COMMANDS, stopIfAsked);
        else es.on(ev.GENERATION_AFTER_COMMANDS, stopIfAsked);
    }

    es.on(ev.GENERATION_STARTED, async (type, _options, dryRun) => {
        if (type === 'quiet' && !dryRun) quietAt = Date.now();
        // A replayed event (this tab is only watching another tab's generation) is not this tab generating.
        if (_options?.ltsReplay || dryRun || type === 'quiet' || !state.active) return;
        await acquire(String(type || 'normal'), type === 'impersonate' ? 'impersonate' : 'generate');
    });

    es.on(ev.GROUP_WRAPPER_STARTED, async () => {
        if (!state.active) return;
        await acquire('group', 'generate');
    });

    // Arm after every other listener so extension-made raw requests in between don't consume it.
    es.makeLast(ev.GENERATE_AFTER_DATA, (_data, dryRun) => {
        // Also comes for background generations that extensions run in between; those aren't the reply.
        if (dryRun) return;
        if (quietPreparing) {
            quietPreparing = false;
            return;
        }
        if (!state.active) return;
        armedType = currentType || 'normal';
        if (state.op) socket.send({ t: 'op.target', opId: state.op.opId, target: replyTarget(armedType) });
    });

    es.on(ev.GENERATION_ENDED, () => {
        const op = state.op;
        // A background generation ended while the reply is still being prepared.
        if (op?.preparing && quietAt >= op.preparingAt) return;
        // Stop also ends up here, but SillyTavern may carry on preparing: remembered until the request is made.
        if (!state.early?.stopped) clearEarly();
        if (!op) {
            if (denied) recoverFromDenial();
            return;
        }
        if (op.preparing) op.preparing = false; // ended before anything was requested
        setTimeout(settle, 400);
    });

    es.on(ev.GENERATION_STOPPED, () => {
        if (state.op) socket.send({ t: 'stop', opId: state.op.opId });
    });

    es.on(ev.STREAM_TOKEN_RECEIVED, relayOnToken);
}

export async function recoverFromDenial() {
    const info = denied;
    if (!info) return;
    denied = null;
    await sleep(300);
    forget(specKey(currentSpec())); // the message goes back into the input box instead
    await resync('denied');
    if (info?.text && !$('#send_textarea').val()) {
        $('#send_textarea').val(info.text).trigger('input');
    }
}

socket.on('stop.request', (msg) => {
    if (state.op?.opId !== msg.opId) return;
    toast('info', 'Stopped from another tab.', 'Live Tab Sync', { timeOut: 2000 });
    try {
        script.stopGeneration();
    } catch (error) {
        log.warn('stopGeneration failed', error);
    }
});

socket.onDisconnect(() => {
    // Keep generating locally; the op is resumed on reconnect if the server still has it.
    clearInterval(relayTimer);
    relayTimer = null;
});

socket.onConnect(({ resumed, ownedOp }) => {
    if (state.op) {
        if (resumed || ownedOp === state.op.opId) {
            // Anything sent just before the drop may not have arrived; snapshots are full text, so resend them.
            state.op.lastMes = null;
            state.op.lastReasoning = null;
            state.op.lastThink = null;
            state.op.ended = false;
            startRelay();
        }
        else {
            // Server lost our op (restart or long disconnect).
            clearInterval(doneTimer);
            state.op = null;
        }
    }
});
