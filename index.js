// Live Tab Sync — UI extension entry point.
// Requires the "live-tab-sync" server plugin. Without it, this extension does nothing and SillyTavern runs as normal.
import { st, checkFeatures } from './src/st.js';
import { state, settings, PLUGIN_BASE, PROTOCOL, log, toast } from './src/state.js';
import * as socket from './src/socket.js';
import { installPublicApi, fire } from './src/api.js';
import { installFetchWrapper } from './src/fetch-wrapper.js';
import { installOwnerListeners } from './src/owner.js';
import { syncRoom, startRoomWatch, installInputGating, resync } from './src/room.js';
import { renderSettings, updateStatus } from './src/ui.js';
import './src/entities.js';
import { installLists, listCaptured } from './src/lists.js';
import { checkPluginVersion } from './src/version-check.js';
import { installSession } from './src/session.js';
import { installEditing } from './src/editing.js';
import './src/tasks.js';
import { startSettingsMirror } from './src/settings-mirror.js';
import { startLiveSettings } from './src/entities.js';
import { installUnsaved } from './src/unsaved.js';

async function probePlugin() {
    try {
        const res = await fetch(`${PLUGIN_BASE}/info`, { cache: 'no-store' });
        if (!res.ok) return { ok: false, reason: 'The Live Tab Sync server plugin is not installed or server plugins are disabled.' };
        const info = await res.json();
        if (info.protocol !== PROTOCOL) return { ok: false, reason: `The server plugin speaks protocol ${info.protocol}, this extension needs ${PROTOCOL}. Update both parts.` };
        return { ok: true, info };
    } catch {
        return { ok: false, reason: 'Could not reach the Live Tab Sync server plugin.' };
    }
}

function noticeOnce(reason) {
    const key = 'lts-notice-shown';
    try {
        if (sessionStorage.getItem(key) === reason) return;
        sessionStorage.setItem(key, reason);
    } catch { /* ignore */ }
    toast('warning', `${reason} Running as normal SillyTavern.`, 'Live Tab Sync', { timeOut: 10000 });
}

async function boot() {
    installPublicApi();
    await renderSettings();
    const s = settings();
    if (!s.enabled) {
        state.inactiveReason = 'Disabled in settings.';
        updateStatus();
        return;
    }

    const missing = checkFeatures();
    if (missing.length) {
        state.inactiveReason = 'This SillyTavern version is not supported.';
        log.warn('missing SillyTavern exports:', missing.join(', '));
        noticeOnce('This SillyTavern version is missing features Live Tab Sync needs.');
        updateStatus();
        return;
    }

    const probe = await probePlugin();
    if (!probe.ok) {
        state.inactiveReason = probe.reason;
        noticeOnce(probe.reason);
        updateStatus();
        return;
    }
    checkPluginVersion(probe.info.version);
    state.features = Array.isArray(probe.info.features) ? probe.info.features.map(String) : [];

    installFetchWrapper();
    installOwnerListeners();
    installInputGating();
    installEditing();
    installLists();
    installSession();
    installUnsaved();
    startSettingsMirror();
    startLiveSettings();
    log.debug('character list captured:', listCaptured());

    socket.onConnect(({ epochChanged }) => {
        state.active = true;
        if (epochChanged) {
            // Server restarted: anything we cached about rooms is stale.
            resync('epoch');
        } else {
            syncRoom(true);
        }
        updateStatus();
        fire('connected', {});
    });
    socket.onDisconnect(() => {
        updateStatus();
        fire('disconnected', {});
    });

    st.eventSource.on(st.eventTypes.CHAT_CHANGED, () => {
        if (state.connected) syncRoom();
        updateStatus();
    });

    for (const event of ['room-busy', 'room-idle', 'presence', 'role-changed', 'room-changed']) {
        window.STLiveSync.on(event, () => updateStatus());
    }

    let lastActivity = 0;
    const activity = () => {
        if (Date.now() - lastActivity < 5000) return;
        lastActivity = Date.now();
        socket.send({ t: 'activity' });
    };
    window.addEventListener('pointerdown', activity, { passive: true, capture: true });
    window.addEventListener('keydown', activity, { passive: true, capture: true });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            activity();
            socket.reconnectNow();
        }
    });

    state.active = true;
    startRoomWatch();
    await socket.connect();
    updateStatus();
    log.info(`ready (server plugin v${probe.info.version})`);
}

jQuery(async () => {
    const run = async () => {
        try {
            await boot();
        } catch (error) {
            log.error('failed to start; running as normal SillyTavern', error);
            state.active = false;
        }
    };
    if (st.eventSource && st.eventTypes?.APP_READY) {
        let started = false;
        const start = () => { if (!started) { started = true; run(); } };
        st.eventSource.on(st.eventTypes.APP_READY, start);
        // APP_READY auto-fires for late listeners in recent versions; fall back after a delay just in case.
        setTimeout(start, 8000);
    } else {
        run();
    }
});
