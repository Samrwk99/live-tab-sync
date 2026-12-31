import { st } from './st.js';

export const PLUGIN_BASE = '/api/plugins/live-tab-sync';
export const PROTOCOL = 2;
export const VERSION = '1.6.0';
export const SETTINGS_KEY = 'liveTabSync';

export const DEFAULT_LIVE_KEYS = [
    'extension_settings.note.default',
    'extension_settings.note.defaultPosition',
    'extension_settings.note.defaultDepth',
    'extension_settings.note.defaultInterval',
    'extension_settings.note.defaultRole',
    'extension_settings.note.chara',
    'extension_settings.note.allowWIScan',
    'power_user.personas',
    'power_user.persona_descriptions',
    'power_user.default_persona',
    'extension_settings.regex',
    // Data Bank documents (global and per character) and which ones are turned off. Chat documents live in the chat.
    'extension_settings.attachments',
    'extension_settings.character_attachments',
    'extension_settings.disabled_attachments',
];

/** Bumped whenever DEFAULT_LIVE_KEYS gains entries, so existing installs pick them up. */
const LIVE_KEYS_VERSION = 3;

export const SPECTATOR_EVENTS = [
    'STREAM_TOKEN_RECEIVED',
    'MESSAGE_UPDATED',
    'MESSAGE_EDITED',
    'MESSAGE_DELETED',
    'MESSAGE_SWIPED',
    'MESSAGE_SENT',
    'USER_MESSAGE_RENDERED',
    'MESSAGE_RECEIVED',
    'CHARACTER_MESSAGE_RENDERED',
    'GENERATION_STARTED',
    'GENERATION_ENDED',
];

export const TIERS = {
    minimal: [],
    visual: ['STREAM_TOKEN_RECEIVED', 'MESSAGE_UPDATED'],
    everything: SPECTATOR_EVENTS,
};

export const DEFAULT_SETTINGS = {
    enabled: true,
    ownerClosePolicy: 'continue',
    maxMinutes: 10,
    runMissedPostprocess: true,
    autoContinueGroupChain: false,
    spectatorTier: 'minimal',
    spectatorEvents: {},
    liveKeys: [...DEFAULT_LIVE_KEYS],
    showStatus: true,
    debug: false,
    /** Chats larger than this many MB are saved incrementally. 0: always; negative: never. */
    incSaveThresholdMB: 0,
};

/** Mutable runtime state shared by all modules. */
export const state = {
    active: false,          // wrapper + listeners installed and plugin reachable
    connected: false,       // WebSocket open and welcomed
    tabId: '',
    versionMismatch: null,
    detachedSave: null,     // { until }: skip saves of a reply that carries on without this tab
    instance: Math.random().toString(36).slice(2) + Date.now().toString(36),
    epoch: null,
    /** @type {{ spec: any, local: string, rev: number, joined: boolean, busy: any, members: number, tabs: any[] } | null} */
    room: null,
    /** Owner-side operation */
    op: null,
    /** Spectator-side live placeholder */
    live: null,
    replaying: false,
    lastResyncAt: 0,
    lastConnectedAt: 0,
    /** The chat is being reloaded from the server. */
    reloading: false,
    /** Send was pressed and SillyTavern hasn't got as far as showing its Stop button yet: { at, stopped }. */
    early: null,
    /** Features the server plugin reported (from /info and the welcome message). */
    features: [],
};

export function settings() {
    const all = st.extensionSettings;
    if (!all[SETTINGS_KEY]) all[SETTINGS_KEY] = structuredClone(DEFAULT_SETTINGS);
    const s = all[SETTINGS_KEY];
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[key] === undefined) s[key] = structuredClone(value);
    }
    if ((s.liveKeysVersion ?? 1) < LIVE_KEYS_VERSION) {
        for (const key of DEFAULT_LIVE_KEYS) {
            if (!s.liveKeys.includes(key)) s.liveKeys.push(key);
        }
        s.liveKeysVersion = LIVE_KEYS_VERSION;
    }
    return s;
}

export function specKey(spec) {
    if (!spec) return '';
    return spec.type === 'g' ? `g:${spec.id}` : `c:${spec.avatar}/${spec.file}`;
}

/** The room spec of the chat this tab is showing, or null. */
export function currentSpec() {
    try {
        if (st.selectedGroup) {
            const group = st.groups.find(g => g.id === st.selectedGroup);
            return group?.chat_id ? { type: 'g', id: String(group.chat_id) } : null;
        }
        const chid = st.thisChid;
        if (chid !== undefined && chid !== null && st.characters[chid]?.chat) {
            return { type: 'c', avatar: st.characters[chid].avatar, file: String(st.characters[chid].chat) };
        }
    } catch { /* ignore */ }
    return null;
}

export const log = {
    debug: (...args) => { if (settings().debug) console.debug('[Live Tab Sync]', ...args); },
    info: (...args) => console.info('[Live Tab Sync]', ...args),
    warn: (...args) => console.warn('[Live Tab Sync]', ...args),
    error: (...args) => console.error('[Live Tab Sync]', ...args),
};

export function toast(type, message, title = 'Live Tab Sync', options = {}) {
    try {
        window.toastr?.[type]?.(message, title, { preventDuplicates: true, timeOut: 4000, ...options });
    } catch { /* ignore */ }
}

export function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
