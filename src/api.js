import { st } from './st.js';
import { state, settings, TIERS, VERSION, log } from './state.js';
import * as socket from './socket.js';

let replayDepth = 0;
const registered = new Map();
const listeners = new Map();

/** Is a spectator event enabled globally (tier + per-event overrides)? */
export function isEventEnabled(name) {
    const s = settings();
    const override = s.spectatorEvents?.[name];
    if (typeof override === 'boolean') return override;
    return (TIERS[s.spectatorTier] ?? TIERS.minimal).includes(name);
}

/**
 * Emits a synthetic SillyTavern event in a spectator tab, honouring the tier settings
 * and per-extension registrations. Never throws.
 */
export async function emitSpectator(name, ...args) {
    const global = isEventEnabled(name);
    const targets = [...registered.values()].filter(ext => ext.spectatorEvents.includes(name) && typeof ext.onSpectatorEvent === 'function');
    if (!global && targets.length === 0) return;
    replayDepth++;
    state.replaying = true;
    try {
        if (global) {
            const type = st.eventTypes[name];
            if (type) {
                try {
                    await st.eventSource.emit(type, ...args);
                } catch (error) {
                    log.warn(`spectator emit ${name} failed`, error);
                }
            }
        }
        for (const ext of targets) {
            try {
                await ext.onSpectatorEvent(name, ...args);
            } catch (error) {
                log.warn(`extension ${ext.id} spectator handler failed`, error);
            }
        }
    } finally {
        // Several replays can overlap (each awaits listeners), so the flag drops only when the last one ends.
        if (--replayDepth <= 0) {
            replayDepth = 0;
            state.replaying = false;
        }
    }
}

export function fire(event, payload) {
    for (const fn of listeners.get(event) ?? []) {
        try { fn(payload); } catch (error) { log.warn('STLiveSync listener failed', error); }
    }
}

// ------------------------------------------------------------------ message channel for extensions

/** Relayed through the plugin's existing notice relay; tabs older than 1.5.1 ignore this kind. */
const CHANNEL_KIND = 'ext.message';
const MAX_CHANNEL = 64;
const MAX_DATA_CHARS = 256 * 1024;
const channels = new Map();

/**
 * Sends data to this user's other tabs and devices (never this tab, never other users). Live only: tabs that
 * are closed or offline don't get it later. scope 'chat' (default): only tabs with this tab's chat open.
 * @returns {boolean} true if it was sent
 */
function broadcast(channel, data, options = {}) {
    if (typeof channel !== 'string' || !channel || channel.length > MAX_CHANNEL) throw new Error(`channel must be a name of 1 to ${MAX_CHANNEL} characters`);
    const scope = options?.scope ?? 'chat';
    if (scope !== 'chat' && scope !== 'user') throw new Error('scope must be "chat" or "user"');
    let json;
    try {
        json = JSON.stringify(data ?? null);
    } catch {
        throw new Error('data must be plain JSON');
    }
    if (json === undefined) throw new Error('data must be plain JSON');
    if (json.length > MAX_DATA_CHARS) throw new Error(`data is larger than ${MAX_DATA_CHARS / 1024} KB`);
    if (!state.active || !state.connected) return false;
    const room = state.room?.local ?? null;
    if (scope === 'chat' && !room) return false;
    return socket.send({ t: 'notify.entity', kind: CHANNEL_KIND, action: 'send', id: null, payload: { channel, scope, room, data: JSON.parse(json) } });
}

function onMessage(channel, fn) {
    if (typeof channel !== 'string' || !channel || channel.length > MAX_CHANNEL) throw new Error(`channel must be a name of 1 to ${MAX_CHANNEL} characters`);
    if (typeof fn !== 'function') throw new Error('onMessage needs a function');
    if (!channels.has(channel)) channels.set(channel, new Set());
    channels.get(channel).add(fn);
    return () => channels.get(channel)?.delete(fn);
}

function deliver(msg) {
    if (msg?.kind !== CHANNEL_KIND) return;
    const payload = msg.payload;
    if (!payload || typeof payload.channel !== 'string') return;
    const fns = channels.get(payload.channel);
    if (!fns?.size) return;
    const scope = payload.scope === 'user' ? 'user' : 'chat';
    if (scope === 'chat' && (!payload.room || state.room?.local !== payload.room)) return;
    const info = { fromTab: msg.from ?? null, room: payload.room ?? null, scope };
    for (const fn of [...fns]) {
        try { fn(payload.data, info); } catch (error) { log.warn(`message handler for "${payload.channel}" failed`, error); }
    }
}

export function getRole() {
    if (!state.active || !state.room?.joined) return 'idle';
    if (state.op) return 'owner';
    if (state.room.busy) return 'spectator';
    return 'idle';
}

export function installPublicApi() {
    const api = {
        version: VERSION,
        isActive: () => state.active && state.connected,
        getRole,
        getTransport: () => state.transport ?? null,
        isReplaying: () => state.replaying,
        getRoom: () => state.room ? { key: state.room.local, rev: state.room.rev, busy: !!state.room.busy, opKind: state.room.busy?.kind ?? null, members: state.room.members } : null,
        on(event, fn) {
            if (!listeners.has(event)) listeners.set(event, []);
            listeners.get(event).push(fn);
            return () => listeners.set(event, (listeners.get(event) ?? []).filter(f => f !== fn));
        },
        /**
         * @param {{ id: string, spectatorEvents?: string[], onSpectatorEvent?: (name: string, ...args: any[]) => any }} ext
         */
        registerExtension(ext) {
            if (!ext || typeof ext.id !== 'string' || !ext.id) throw new Error('registerExtension requires an id');
            registered.set(ext.id, {
                id: ext.id,
                spectatorEvents: Array.isArray(ext.spectatorEvents) ? ext.spectatorEvents.map(String) : [],
                onSpectatorEvent: ext.onSpectatorEvent,
            });
            log.debug(`extension registered: ${ext.id}`);
            return () => registered.delete(ext.id);
        },
        getRegisteredExtensions: () => [...registered.values()].map(e => ({ id: e.id, spectatorEvents: [...e.spectatorEvents] })),
        broadcast,
        onMessage,
    };
    socket.on('entity.changed', deliver);
    Object.defineProperty(window, 'STLiveSync', { value: Object.freeze(api), configurable: true, writable: false });
}
