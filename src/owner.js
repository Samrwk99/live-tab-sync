import { script, st } from './st.js';
import { state, settings, currentSpec, specKey, log, toast, sleep } from './state.js';
import * as socket from './socket.js';
import { fire } from './api.js';
import { resync, updateBusyUi } from './room.js';

const MAIN_TYPES = new Set(['normal', 'swipe', 'regenerate', 'continue', 'impersonate', 'group', 'first_message', '']);
let relayTimer = null;
let relayTrail = null;
let lastRelayAt = 0;
const RELAY_GAP_MS = 40;
let doneTimer = null;
let denied = null;

/** True if the next generate request should be routed through the plugin. */
export function consumeArm(bodyType) {
    const op = state.op;
    if (!op || !op.armed) return null;
    if (bodyType && !MAIN_TYPES.has(String(bodyType))) return null;
    if (op.genType === 'impersonate') return null;
    op.armed = false;
    return op;
}

export function deniedGeneration() {
    if (!denied) return false;
    if (Date.now() - denied.at > 60_000) {
        denied = null;
        return false;
    }
    return true;
}

export function generationMeta() {
    const oai = st.oai ?? {};
    return {
        mainApi: st.mainApi,
        source: oai.chat_completion_source,
        showThoughts: !!oai.show_thoughts,
        type: state.op?.genType ?? '',
        name: st.name2,
    };
}

async function acquire(genType, kind = 'generate') {
    if (!state.connected) return;
    const spec = currentSpec();
    if (!spec) return;
    if (state.op) {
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
    const reply = await socket.request({
        t: 'lock.acquire',
        room: spec,
        kind,
        genType,
        policy: s.ownerClosePolicy,
        maxMinutes: Number(s.maxMinutes) || 10,
    }, 2500, (late) => {
        // The server granted the lock after we gave up waiting. Nothing will ever use it, so hand it back.
        if (late?.t === 'lock.granted' && late.opId && late.opId !== state.op?.opId) {
            socket.send({ t: 'lock.release', opId: late.opId, force: true });
        }
    });
    if (!reply) {
        log.warn('lock request timed out; continuing without sync for this generation');
        return;
    }
    if (reply.t === 'lock.granted') {
        state.op = { opId: reply.opId, room: specKey(spec), genType, armed: false, startedAt: Date.now(), sp: null, seq: 0, lastMes: null, lastReasoning: null, ended: false };
        denied = null;
        if (state.room) state.room.busy = null;
        updateBusyUi();
        startRelay();
        startDoneWatch();
        fire('role-changed', 'owner');
        return;
    }
    denied = { at: Date.now(), text: String($('#send_textarea').val() ?? '') };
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
        if (++idleTicks >= 3) release('idle');
    }, 500);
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

    es.on(ev.GENERATION_STARTED, async (type, _options, dryRun) => {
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
        if (dryRun || !state.op) return;
        state.op.armed = true;
    });

    es.on(ev.GENERATION_ENDED, () => {
        if (!state.op) {
            if (denied) recoverFromDenial();
            return;
        }
        setTimeout(() => {
            if (state.op && !isGenerating() && !script.isChatSaving) release('ended');
        }, 400);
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

socket.onConnect(({ resumed }) => {
    if (state.op) {
        if (resumed) {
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
