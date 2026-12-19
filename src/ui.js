import { script } from './st.js';
import { state, settings, SPECTATOR_EVENTS, TIERS, VERSION, DEFAULT_SETTINGS, log } from './state.js';
import { mirrorOwnSettings } from './settings-mirror.js';
import { onThresholdChanged } from './inc-save.js';
import { getRole } from './api.js';

let root = null;

export async function renderSettings() {
    // The settings panel is optional: if it cannot be shown, sync must still start.
    try {
        const res = await fetch(new URL('../settings.html', import.meta.url));
        if (!res.ok) throw new Error(`settings.html HTTP ${res.status}`);
        const html = await res.text();
        const container = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
        if (!container) return;
        const wrapper = document.createElement('div');
        wrapper.innerHTML = html;
        root = wrapper.firstElementChild;
        if (!root) throw new Error('settings.html is empty');
        container.append(root);
        bindSettings();
        renderEventGrid();
        updateStatus();
    } catch (error) {
        root = null;
        log.warn('settings UI failed to load', error);
    }
}

function bindSettings() {
    root.querySelector('[data-lts="close-others"]')?.addEventListener('click', () => {
        // Loaded on use: session.js depends on modules that import this one.
        import('./session.js')
            .then(m => m.closeChatsInOtherTabs())
            .catch(error => log.warn('close chats in other tabs failed', error));
    });
    bindDecimalFields();
    for (const el of root.querySelectorAll('[data-lts-setting]')) {
        const key = el.getAttribute('data-lts-setting');
        fillField(el);
        if (el.getAttribute('data-lts-kind') === 'decimal') continue;
        el.addEventListener(el.tagName === 'TEXTAREA' ? 'change' : 'input', () => {
            if (applyingRemote) return;
            const s = settings();
            if (el.type === 'checkbox') s[key] = el.checked;
            else if (el.type === 'number') s[key] = clampNumber(el);
            else if (key === 'liveKeys') s.liveKeys = el.value.split('\n').map(x => x.trim()).filter(Boolean);
            else s[key] = el.value;
            afterSettingChange([key]);
            mirrorOwnSettings();
            script.saveSettingsDebounced();
        });
        if (el.type === 'number') {
            // Show the value actually in use once editing is done (out of range or empty input).
            el.addEventListener('change', () => { if (!applyingRemote) fillField(el); });
        }
    }
}

function clampNumber(el) {
    const min = el.min === '' ? -Infinity : Number(el.min);
    const max = el.max === '' ? Infinity : Number(el.max);
    const fallback = DEFAULT_SETTINGS[el.getAttribute('data-lts-setting')];
    const n = el.value === '' ? NaN : Number(el.value);
    const value = Number.isFinite(n) ? n : fallback;
    return Math.min(max, Math.max(min, el.step === '1' ? Math.round(value) : value));
}

function fillField(el) {
    const key = el.getAttribute('data-lts-setting');
    const s = settings();
    if (el.getAttribute('data-lts-kind') === 'decimal') {
        el.value = formatDecimal(s[key]);
        showDecimalError(el, '');
    } else if (el.type === 'checkbox') el.checked = !!s[key];
    else if (key === 'liveKeys') el.value = (s.liveKeys ?? []).join('\n');
    else el.value = s[key] ?? '';
}

/** UI side effects of a setting changing, here or in another tab. */
// ------------------------------------------------------------------ ADVANCED: decimal fields START
// Used by the incremental-save threshold in the "Advanced" part of settings.html. If that part is commented
// out, this code finds no field and does nothing; the saved value or the default still applies.

/** Reads a number typed by the user: integers or decimals, "," or "." as the decimal mark. Empty means 0. */
export function parseDecimal(text) {
    const value = String(text ?? '').trim();
    if (value === '') return 0;
    const normal = value.replace(',', '.');
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(normal)) return null;
    const n = Number(normal);
    if (!Number.isFinite(n)) return null;
    return n === 0 ? 0 : n;
}

export function formatDecimal(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n === 0) return '0';
    return String(n);
}

function showDecimalError(el, message) {
    const error = el.closest('[data-lts="advanced"]')?.querySelector('[data-lts="threshold-error"]');
    if (error) error.textContent = message;
}

function bindDecimalFields() {
    for (const el of root.querySelectorAll('[data-lts-kind="decimal"]')) {
        const key = el.getAttribute('data-lts-setting');
        const apply = () => {
            if (applyingRemote) return;
            const s = settings();
            const value = parseDecimal(el.value);
            if (value === null) {
                showDecimalError(el, `"${el.value.trim()}" isn't a number. Use a whole number or a decimal, for example 2 or 0.5. The value stays ${formatDecimal(s[key])}.`);
                el.value = formatDecimal(s[key]);
                return;
            }
            showDecimalError(el, '');
            el.value = formatDecimal(value);
            if (Object.is(Number(s[key]), value)) return;
            s[key] = value;
            afterSettingChange([key]);
            mirrorOwnSettings();
            script.saveSettingsDebounced();
        };
        el.addEventListener('change', apply);
        el.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                apply();
            }
        });
        el.addEventListener('input', () => showDecimalError(el, ''));
    }
}
// ------------------------------------------------------------------ ADVANCED: decimal fields END

function afterSettingChange(keys) {
    if (keys.includes('spectatorTier') || keys.includes('spectatorEvents')) renderEventGrid();
    if (keys.some(k => k === 'showStatus' || k === 'enabled')) updateStatus();
    if (keys.includes('incSaveThresholdMB')) onThresholdChanged();
}

let applyingRemote = false;

/**
 * Shows settings that another tab or device changed. A field being edited here loses focus and
 * takes the new value straight away.
 */
export function applyRemoteSettings(keys) {
    if (!root) return;
    applyingRemote = true;
    try {
        const focused = document.activeElement;
        if (focused && root.contains(focused)) {
            const focusedKey = focused.getAttribute('data-lts-setting') ?? (focused.closest('[data-lts="events"]') ? 'spectatorEvents' : null);
            const affected = keys.includes(focusedKey) || (focusedKey === 'spectatorEvents' && keys.includes('spectatorTier'));
            if (affected) focused.blur();
        }
        for (const el of root.querySelectorAll('[data-lts-setting]')) {
            if (keys.includes(el.getAttribute('data-lts-setting'))) fillField(el);
        }
        afterSettingChange(keys);
    } finally {
        applyingRemote = false;
    }
}

function renderEventGrid() {
    const grid = root?.querySelector('[data-lts="events"]');
    if (!grid) return;
    const s = settings();
    const tier = TIERS[s.spectatorTier] ?? [];
    grid.innerHTML = '';
    for (const name of SPECTATOR_EVENTS) {
        const label = document.createElement('label');
        const span = document.createElement('span');
        span.textContent = name;
        const select = document.createElement('select');
        select.className = 'text_pole';
        const inherited = tier.includes(name) ? 'on' : 'off';
        for (const [value, text] of [['', `tier (${inherited})`], ['on', 'on'], ['off', 'off']]) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = text;
            select.append(option);
        }
        const override = s.spectatorEvents?.[name];
        select.value = override === true ? 'on' : override === false ? 'off' : '';
        select.addEventListener('change', () => {
            if (applyingRemote) return;
            s.spectatorEvents = s.spectatorEvents ?? {};
            if (select.value === '') delete s.spectatorEvents[name];
            else s.spectatorEvents[name] = select.value === 'on';
            mirrorOwnSettings();
            script.saveSettingsDebounced();
        });
        label.append(span, select);
        grid.append(label);
    }
}

export function updateStatus() {
    const s = settings();
    const online = state.active && state.connected;
    const busy = !!state.room?.busy || !!state.op;
    let text;
    if (!s.enabled) text = state.active ? 'Turned off: stops when the page is reloaded.' : 'Disabled. SillyTavern is running as normal.';
    else if (!state.active) text = state.inactiveReason ?? 'Not running.';
    else if (!state.connected) text = 'Connecting to the server plugin…';
    else if (!state.room) text = `Connected${state.transport === 'sse' ? ' (SSE fallback)' : ''}. No chat open.`;
    else {
        const role = getRole();
        const others = Math.max((state.room.members ?? 1) - 1, 0);
        text = `Connected${state.transport === 'sse' ? ' (SSE fallback)' : ''} · ${others} other tab${others === 1 ? '' : 's'} in this chat · ${role === 'owner' ? 'this tab is generating' : role === 'spectator' ? 'another tab is generating' : 'idle'}`;
    }

    if (root) {
        const pill = root.querySelector('[data-lts="status-pill"]');
        pill.textContent = online ? 'live' : 'offline';
        pill.classList.toggle('lts-online', online);
        pill.classList.toggle('lts-offline', !online);
        const mismatch = state.versionMismatch;
        root.querySelector('[data-lts="status-line"]').textContent = mismatch
            ? `Version mismatch: plugin ${mismatch.plugin} / extension ${mismatch.extension}. The first two numbers must match. ${text}`
            : `${text} (v${VERSION})`;
        const tabs = root.querySelector('[data-lts="tabs"]');
        const list = state.room?.tabs ?? [];
        tabs.textContent = list.length
            ? `In this chat: ${list.map(t => (t.tabId === state.tabId ? `${t.label || 'tab'} (this tab)` : t.label || 'tab')).join(', ')}`
            : '';
    }

    let dot = document.getElementById('lts-dot');
    if (!s.showStatus || (!s.enabled && !state.active)) {
        dot?.remove();
        return;
    }
    if (!dot) {
        dot = document.createElement('div');
        dot.id = 'lts-dot';
        document.body.append(dot);
    }
    dot.className = online ? (busy ? 'lts-busy' : 'lts-online') : 'lts-offline';
    dot.title = `Live Tab Sync: ${text}`;
}
