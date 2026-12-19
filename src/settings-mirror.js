// Mirrors this extension's own settings (extension_settings.liveTabSync) between all of the user's
// tabs and devices in real time. Every key of that object is covered, including keys added in later
// versions, and nothing outside it. Changes travel as one entry per changed key, so two tabs changing
// different settings at the same moment don't undo each other.
import { script } from './st.js';
import { settings, DEFAULT_SETTINGS, TIERS, SETTINGS_KEY, log } from './state.js';
import * as socket from './socket.js';
import { applyRemoteSettings } from './ui.js';

export const MIRROR_PREFIX = `extension_settings.${SETTINGS_KEY}.`;

const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_VALUE_CHARS = 256 * 1024;
const POLICIES = new Set(['continue', 'room-empty', 'owner-leaves']);
const INVALID = Symbol('invalid');

/** key -> JSON of the value this tab last sent, received or started with. */
let snapshot = null;
/** Keys changed here that could not be sent yet (no connection). */
const unsent = new Set();
/** Keys changed here whose new value may not be on disk yet. */
const unsaved = new Set();
let connectedBefore = false;
let reconcileTimer = null;

function toJson(value) {
    try { return JSON.stringify(value); } catch { return undefined; }
}

/** True for paths handled here rather than by the general live settings keys. */
export function isOwnSettingsPath(path) {
    return path === `extension_settings.${SETTINGS_KEY}` || String(path).startsWith(MIRROR_PREFIX);
}

export function startSettingsMirror() {
    snapshot = new Map();
    for (const [key, value] of Object.entries(settings())) {
        const json = toJson(value);
        if (json !== undefined) snapshot.set(key, json);
    }
    socket.on('settings.live', onLive);
    socket.onConnect(() => {
        if (connectedBefore) {
            // Changes from other tabs may have been missed while offline: catch up from disk once their
            // debounced saves have landed, then send whatever this tab changed meanwhile.
            clearTimeout(reconcileTimer);
            reconcileTimer = setTimeout(() => { reconcile().catch(error => log.warn('settings catch-up failed', error)); }, 2500);
        } else {
            flushUnsent();
        }
        connectedBefore = true;
    });
}

/** Sends every setting that differs from what the other tabs last saw. Call after any change. */
export function mirrorOwnSettings() {
    if (!snapshot) return;
    const values = {};
    for (const [key, value] of Object.entries(settings())) {
        if (UNSAFE.has(key)) continue;
        const json = toJson(value);
        if (json === undefined || json.length > MAX_VALUE_CHARS || snapshot.get(key) === json) continue;
        snapshot.set(key, json);
        values[MIRROR_PREFIX + key] = JSON.parse(json);
        unsent.add(key);
        unsaved.add(key);
    }
    send(values);
}

/** Called after a settings save succeeded, with the body that was saved. */
export function settingsSaved(body) {
    if (!snapshot) return;
    const saved = body?.extension_settings?.[SETTINGS_KEY];
    if (!saved || typeof saved !== 'object') return;
    for (const key of [...unsaved]) {
        if (toJson(saved[key]) === snapshot.get(key)) unsaved.delete(key);
    }
}

function send(values) {
    const keys = Object.keys(values);
    if (!keys.length) return;
    if (socket.send({ t: 'settings.live', values })) {
        for (const path of keys) unsent.delete(path.slice(MIRROR_PREFIX.length));
    }
}

function flushUnsent() {
    const values = {};
    const s = settings();
    for (const key of unsent) {
        if (key in s) values[MIRROR_PREFIX + key] = structuredClone(s[key]);
        else unsent.delete(key);
    }
    send(values);
}

function onLive(msg) {
    if (!snapshot || !msg?.values || typeof msg.values !== 'object') return;
    const s = settings();
    const changed = [];
    for (const [path, value] of Object.entries(msg.values)) {
        if (!path.startsWith(MIRROR_PREFIX)) continue;
        const key = path.slice(MIRROR_PREFIX.length);
        if (adopt(s, key, value)) changed.push(key);
    }
    if (changed.length) applyRemoteSettings(changed);
}

/** Takes a value set elsewhere. Returns true if this tab's value changed. */
function adopt(s, key, value) {
    if (!key || key.includes('.') || UNSAFE.has(key)) return false;
    const clean = validate(key, value);
    if (clean === INVALID) return false;
    const json = toJson(clean);
    if (json === undefined || json.length > MAX_VALUE_CHARS) return false;
    snapshot.set(key, json);
    unsent.delete(key);
    unsaved.delete(key);
    if (toJson(s[key]) === json) return false;
    s[key] = clean;
    return true;
}

function plainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Checks a received value against the shape of the setting. Unknown (newer) keys are kept as sent. */
function validate(key, value) {
    if (value === undefined) return INVALID;
    const fallback = DEFAULT_SETTINGS[key];
    switch (key) {
        case 'maxMinutes': {
            const n = Number(value);
            return typeof value === 'number' && Number.isFinite(n) ? Math.min(240, Math.max(1, Math.round(n))) : INVALID;
        }
        case 'ownerClosePolicy':
            return POLICIES.has(value) ? value : INVALID;
        case 'spectatorTier':
            return typeof value === 'string' && Object.hasOwn(TIERS, value) ? value : INVALID;
        case 'liveKeys':
            return Array.isArray(value) && value.every(x => typeof x === 'string') ? [...value] : INVALID;
        case 'spectatorEvents': {
            if (!plainObject(value)) return INVALID;
            const out = {};
            for (const [name, on] of Object.entries(value)) {
                if (UNSAFE.has(name) || typeof on !== 'boolean') return INVALID;
                out[name] = on;
            }
            return out;
        }
        default:
            break;
    }
    if (fallback === undefined) return structuredClone(value);
    if (Array.isArray(fallback)) return Array.isArray(value) ? structuredClone(value) : INVALID;
    if (plainObject(fallback)) return plainObject(value) ? structuredClone(value) : INVALID;
    if (typeof fallback === 'number') return typeof value === 'number' && Number.isFinite(value) ? value : INVALID;
    return typeof value === typeof fallback ? value : INVALID;
}

/** After a reconnect: take what other tabs saved while this one was offline. */
async function reconcile() {
    if (!socket.isOpen()) return;
    let disk = null;
    try {
        const res = await socket.getOriginalFetch()('/api/settings/get', { method: 'POST', headers: script.getRequestHeaders(), body: '{}' });
        if (res.ok) disk = JSON.parse((await res.json())?.settings ?? 'null')?.extension_settings?.[SETTINGS_KEY] ?? null;
    } catch (error) {
        log.debug('settings catch-up: could not read saved settings', error);
    }
    if (plainObject(disk)) {
        const s = settings();
        const changed = [];
        for (const [key, value] of Object.entries(disk)) {
            // Keys changed here and not yet saved or sent are newer than the disk copy.
            if (unsent.has(key) || unsaved.has(key)) continue;
            if (adopt(s, key, value)) changed.push(key);
        }
        if (changed.length) {
            log.debug('settings caught up from disk:', changed.join(', '));
            applyRemoteSettings(changed);
        }
    }
    flushUnsent();
}
