import { script } from './st.js';
import { state, settings, SPECTATOR_EVENTS, TIERS, VERSION, log } from './state.js';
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
    const s = settings();
    for (const el of root.querySelectorAll('[data-lts-setting]')) {
        const key = el.getAttribute('data-lts-setting');
        if (el.type === 'checkbox') el.checked = !!s[key];
        else if (key === 'liveKeys') el.value = (s.liveKeys ?? []).join('\n');
        else el.value = s[key];
        el.addEventListener(el.tagName === 'TEXTAREA' ? 'change' : 'input', () => {
            if (el.type === 'checkbox') s[key] = el.checked;
            else if (el.type === 'number') s[key] = Math.max(1, Number(el.value) || 10);
            else if (key === 'liveKeys') s.liveKeys = el.value.split('\n').map(x => x.trim()).filter(Boolean);
            else s[key] = el.value;
            if (key === 'spectatorTier') renderEventGrid();
            if (key === 'showStatus') updateStatus();
            script.saveSettingsDebounced();
        });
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
            s.spectatorEvents = s.spectatorEvents ?? {};
            if (select.value === '') delete s.spectatorEvents[name];
            else s.spectatorEvents[name] = select.value === 'on';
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
    if (!s.enabled) text = 'Disabled. SillyTavern is running as normal.';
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
    if (!s.showStatus || !s.enabled) {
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
