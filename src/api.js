import { st } from './st.js';
import { state, settings, TIERS, VERSION, log } from './state.js';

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
    };
    Object.defineProperty(window, 'STLiveSync', { value: Object.freeze(api), configurable: true, writable: false });
}
