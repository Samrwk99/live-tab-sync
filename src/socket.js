import { headers } from './st.js';
import { state, PLUGIN_BASE, PROTOCOL, VERSION, log } from './state.js';
import { checkPluginVersion } from './version-check.js';

const handlers = new Map();
const pending = new Map();
/** @type {{ kind: 'ws'|'sse', isOpen: () => boolean, send: (m: any) => boolean, close: () => void } | null} */
let conn = null;
let mode = 'ws';
let wsFailures = 0;
let sseRetryWsAt = 0;
const WS_FAILURES_BEFORE_SSE = 2;
const SSE_RETRY_WS_MS = 10 * 60 * 1000;
const SSE_WATCHDOG_MS = 45_000;
let backoff = 1000;
let reconnectTimer = null;
let originalFetch = window.fetch.bind(window);
let stopped = false;
let onConnectCallbacks = [];
let onDisconnectCallbacks = [];

export function setOriginalFetch(fn) {
    originalFetch = fn;
}

export function getOriginalFetch() {
    return originalFetch;
}

export function on(type, fn) {
    if (!handlers.has(type)) handlers.set(type, []);
    handlers.get(type).push(fn);
}

export function onConnect(fn) {
    onConnectCallbacks.push(fn);
}

export function onDisconnect(fn) {
    onDisconnectCallbacks.push(fn);
}

export function send(message) {
    if (!conn || !conn.isOpen() || !state.connected) return false;
    try {
        return conn.send(message);
    } catch {
        return false;
    }
}

/**
 * Sends a message and waits for a reply carrying the same reqId.
 * @returns {Promise<any|null>} reply, or null on timeout/disconnect
 */
export function request(message, timeoutMs = 3000, onLate = null) {
    const reqId = Math.random().toString(36).slice(2);
    return new Promise((resolve) => {
        if (!send({ ...message, reqId })) return resolve(null);
        const timer = setTimeout(() => {
            if (onLate) {
                // The answer may still arrive later on a slow link; whoever asked gets to react to it.
                pending.set(reqId, onLate);
                setTimeout(() => pending.delete(reqId), 60_000);
            } else {
                pending.delete(reqId);
            }
            resolve(null);
        }, timeoutMs);
        pending.set(reqId, (reply) => {
            clearTimeout(timer);
            resolve(reply);
        });
    });
}

function tabId() {
    let id = '';
    try {
        id = sessionStorage.getItem('lts-tab-id') || '';
    } catch { /* ignore */ }
    if (!/^[\w-]{8,64}$/.test(id)) {
        id = (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^\w-]/g, '');
        try { sessionStorage.setItem('lts-tab-id', id); } catch { /* ignore */ }
    }
    return id;
}

function tabLabel() {
    const ua = navigator.userAgent;
    const device = /Mobi|Android|iPhone|iPad/i.test(ua) ? 'Mobile' : 'Desktop';
    const browser = /Firefox\//.test(ua) ? 'Firefox' : /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    return `${device} · ${browser}`;
}

function handleMessage(msg) {
    if (msg.t === 'welcome') {
        const previousEpoch = state.epoch;
        state.tabId = msg.tabId;
        try { sessionStorage.setItem('lts-tab-id', msg.tabId); } catch { /* ignore */ }
        state.epoch = msg.epoch;
        state.connected = true;
        state.lastConnectedAt = Date.now();
        if (msg.version) checkPluginVersion(String(msg.version));
        if (Array.isArray(msg.features)) state.features = msg.features.map(String);
        state.transport = conn?.kind ?? 'ws';
        backoff = 1000;
        wsFailures = 0;
        log.debug('connected', conn?.kind, msg);
        for (const fn of onConnectCallbacks) {
            try { fn({ resumed: msg.resumed, ownedOp: msg.ownedOp ?? null, epochChanged: !!previousEpoch && previousEpoch !== msg.epoch }); } catch (error) { log.error(error); }
        }
        return;
    }
    if (msg.reqId && pending.has(msg.reqId)) {
        const fn = pending.get(msg.reqId);
        pending.delete(msg.reqId);
        fn(msg);
    }
    for (const fn of handlers.get(msg.t) ?? []) {
        Promise.resolve().then(() => fn(msg)).catch(error => log.error(`handler ${msg.t} failed`, error));
    }
}

/** Called when the active connection ends, whichever transport it was. */
function onClosed(mine, openedOk) {
    if (conn !== mine) return;
    const wasConnected = state.connected;
    if (wasConnected) state.lastConnectedAt = Date.now();
    state.connected = false;
    conn = null;
    if (mine.kind === 'ws' && !openedOk) {
        // Never got a welcome: the upgrade may be blocked by a proxy. After a few misses, use SSE.
        wsFailures++;
        if (wsFailures >= WS_FAILURES_BEFORE_SSE) {
            mode = 'sse';
            sseRetryWsAt = Date.now() + SSE_RETRY_WS_MS;
            log.debug('WebSocket unavailable, falling back to SSE');
        }
    }
    if (wasConnected) {
        for (const fn of onDisconnectCallbacks) {
            try { fn(); } catch (error) { log.error(error); }
        }
    }
    if (!stopped) scheduleReconnect();
}

function helloFields() {
    return { protocol: PROTOCOL, version: VERSION, tabId: state.tabId || tabId(), instance: state.instance, label: tabLabel() };
}

function openWebSocket(ticket) {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${proto}://${location.host}${ticket.wsPath}?ticket=${encodeURIComponent(ticket.ticket)}`);
    let welcomed = false;
    const mine = {
        kind: 'ws',
        isOpen: () => socket.readyState === WebSocket.OPEN,
        send: (message) => { socket.send(JSON.stringify(message)); return true; },
        close: () => { try { socket.close(); } catch { /* ignore */ } },
    };
    conn = mine;
    socket.addEventListener('open', () => {
        socket.send(JSON.stringify({ t: 'hello', ...helloFields() }));
    });
    socket.addEventListener('message', (event) => {
        let msg;
        try {
            msg = JSON.parse(event.data);
        } catch {
            return;
        }
        if (msg.t === 'welcome') welcomed = true;
        handleMessage(msg);
    });
    socket.addEventListener('close', () => onClosed(mine, welcomed));
    socket.addEventListener('error', () => { /* close follows */ });
}

function openEventSource(ticket) {
    const query = new URLSearchParams({ ticket: ticket.ticket, ...Object.fromEntries(Object.entries(helloFields()).map(([k, v]) => [k, String(v ?? '')])) });
    const source = new EventSource(`${PLUGIN_BASE}/events?${query}`);
    let welcomed = false;
    let closed = false;
    let watchdog = null;
    /** Outgoing messages, sent strictly one at a time so the server sees them in order. */
    const outbox = [];
    let draining = false;

    const finish = () => {
        if (closed) return;
        closed = true;
        clearTimeout(watchdog);
        source.close();
        onClosed(mine, welcomed);
    };
    const arm = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(finish, SSE_WATCHDOG_MS);
    };

    const drain = async () => {
        if (draining) return;
        draining = true;
        try {
            while (outbox.length && !closed) {
                const message = outbox.shift();
                try {
                    const res = await originalFetch(`${PLUGIN_BASE}/send`, {
                        method: 'POST',
                        headers: headers(),
                        body: JSON.stringify({ tabId: state.tabId, msg: message }),
                    });
                    if (res.status === 410) {
                        finish(); // the server no longer knows this tab: reconnect
                        return;
                    }
                } catch { /* a dropped stream will trigger a reconnect */ }
            }
        } finally {
            draining = false;
        }
    };

    const mine = {
        kind: 'sse',
        isOpen: () => !closed && welcomed,
        send: (message) => {
            if (closed) return false;
            // Stream snapshots carry the full text, so a newer one makes a waiting older one redundant.
            if (message.t === 'stream.state') {
                const waiting = outbox.find(m => m.t === 'stream.state' && m.opId === message.opId);
                if (waiting) {
                    Object.assign(waiting, message);
                    return true;
                }
            }
            outbox.push({ ...message });
            drain();
            return true;
        },
        close: () => finish(),
    };
    conn = mine;
    arm();
    source.addEventListener('ping', arm);
    source.addEventListener('message', (event) => {
        arm();
        let msg;
        try {
            msg = JSON.parse(event.data);
        } catch {
            return;
        }
        if (msg.t === 'welcome') welcomed = true;
        handleMessage(msg);
    });
    // EventSource would retry with the same one-time ticket; we reconnect ourselves with a new one.
    source.addEventListener('error', finish);
}

export async function connect() {
    stopped = false;
    clearTimeout(reconnectTimer);
    if (conn) return;
    let ticket;
    try {
        const res = await originalFetch(`${PLUGIN_BASE}/ticket`, { method: 'POST', headers: headers(), body: '{}' });
        if (!res.ok) throw new Error(`ticket HTTP ${res.status}`);
        ticket = await res.json();
    } catch (error) {
        log.debug('ticket request failed', error);
        scheduleReconnect();
        return;
    }
    if (conn) return;
    if (mode === 'sse' && Date.now() >= sseRetryWsAt) {
        mode = 'ws';
        wsFailures = WS_FAILURES_BEFORE_SSE - 1; // one miss sends us straight back
    }
    if (mode === 'sse' && typeof EventSource !== 'undefined') openEventSource(ticket);
    else openWebSocket(ticket);
}

function scheduleReconnect() {
    if (stopped) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 15000);
}

/** Drops a connection we no longer trust and reconnects right away. */
function forceDrop() {
    const dead = conn;
    if (!dead) return;
    try { dead.close(); } catch { /* ignore */ }
    onClosed(dead, true);
}

let probing = false;
let missedProbes = 0;

/**
 * Checks that the connection is really alive (a sleeping laptop or a changed network can leave a socket that
 * looks open but is dead) and reconnects if it isn't.
 */
export async function checkConnection() {
    if (stopped || probing) return;
    if (!conn) {
        reconnectNow();
        return;
    }
    if (!conn.isOpen() || !state.connected) return; // still connecting
    probing = true;
    try {
        const mine = conn;
        const reply = await request({ t: 'ping' }, 4000);
        if (reply) {
            missedProbes = 0;
        } else if (conn === mine && ++missedProbes >= 1) {
            log.debug('connection did not answer; reconnecting');
            missedProbes = 0;
            forceDrop();
        }
    } finally {
        probing = false;
    }
}

window.addEventListener('online', () => checkConnection());
window.addEventListener('pageshow', () => checkConnection());
document.addEventListener('resume', () => checkConnection());
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkConnection();
});
setInterval(() => {
    if (document.visibilityState === 'visible') checkConnection();
}, 30_000);

export function reconnectNow() {
    backoff = 1000;
    if (!conn) connect();
}

export function disconnect() {
    stopped = true;
    clearTimeout(reconnectTimer);
    const current = conn;
    conn = null;
    try { current?.close(); } catch { /* ignore */ }
    state.connected = false;
}

/** The page is closing: tell the server, so it doesn't wait for this tab to come back. */
export function sendBye() {
    if (!conn || !state.connected) return;
    try {
        if (conn.kind === 'ws') conn.send({ t: 'bye' });
        else originalFetch(`${PLUGIN_BASE}/send`, { method: 'POST', keepalive: true, headers: headers(), body: JSON.stringify({ tabId: state.tabId, msg: { t: 'bye' } }) }).catch(() => { });
    } catch { /* ignore */ }
}

export function isOpen() {
    return !!conn && conn.isOpen() && state.connected;
}
