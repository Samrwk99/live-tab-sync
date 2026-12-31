import { script, st } from './st.js';
import { state, PLUGIN_BASE, specKey, log, toast } from './state.js';
import * as socket from './socket.js';
import { consumeArm, deniedGeneration, generationMeta, recoverFromDenial, requestSent, replyStarted, dropOp, chatSaved, deny, stoppedWhilePreparing } from './owner.js';
import { resync } from './room.js';
import { observe } from './entities.js';
import { confirmSaved } from './editing.js';
import * as inc from './inc-save.js';
import * as unsaved from './unsaved.js';

const GENERATE_TARGETS = new Set([
    '/api/backends/chat-completions/generate',
    '/api/backends/text-completions/generate',
    '/api/backends/kobold/generate',
    '/api/novelai/generate',
]);
const SAVE_TARGETS = new Set(['/api/chats/save', '/api/chats/group/save']);
const OBSERVED = new Set([
    '/api/characters/create', '/api/characters/import', '/api/characters/duplicate', '/api/characters/edit',
    '/api/characters/edit-attribute', '/api/characters/merge-attributes', '/api/characters/edit-avatar',
    '/api/characters/rename', '/api/characters/delete',
    '/api/groups/create', '/api/groups/edit', '/api/groups/delete',
    '/api/chats/rename', '/api/chats/delete', '/api/chats/group/delete', '/api/chats/import', '/api/chats/group/import',
    '/api/presets/save', '/api/presets/delete', '/api/presets/restore',
    '/api/worldinfo/edit', '/api/worldinfo/delete', '/api/worldinfo/import',
    '/api/quick-replies/save', '/api/quick-replies/delete',
    '/api/settings/save',
    '/api/avatars/upload', '/api/avatars/delete',
    '/api/backgrounds/upload', '/api/backgrounds/delete', '/api/backgrounds/rename',
]);

let installed = false;
let originalFetch = null;

function pathOf(input) {
    try {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : null;
        if (!url) return null;
        const parsed = new URL(url, location.href);
        if (parsed.origin !== location.origin) return null;
        return parsed.pathname;
    } catch {
        return null;
    }
}

function bodyType(init) {
    if (typeof init?.body !== 'string') return undefined;
    try {
        return JSON.parse(init.body)?.type;
    } catch {
        return undefined;
    }
}

function withHeaders(init, extra) {
    const headers = new Headers(init?.headers ?? {});
    for (const [key, value] of Object.entries(extra)) {
        if (value !== undefined && value !== null) headers.set(key, String(value));
    }
    return { ...init, headers };
}

function synthetic(status, body) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function handleGenerate(path, input, init) {
    if (deniedGeneration()) {
        setTimeout(recoverFromDenial, 1500);
        return synthetic(409, { error: { message: 'This chat is busy in another tab.' } });
    }
    const armed = consumeArm(bodyType(init));
    if (armed && stoppedWhilePreparing()) throw new DOMException('Generation was aborted.', 'AbortError');
    // Without a reservation (it got lost, or the connection just dropped) a newer plugin makes one with the request.
    const canReserve = armed?.lock.room && state.tabId && (state.features ?? []).includes('implicit-op');
    if (!armed || (!armed.op && !canReserve) || (!state.connected && !canReserve)) return originalFetch(input, init);
    let op = armed.op;

    const signal = init?.signal;
    if (signal) {
        signal.addEventListener('abort', () => {
            const current = op ?? state.op;
            if (!current || current.detached || socket.send({ t: 'stop', opId: current.opId })) return;
            // No live connection right now: tell the plugin directly, or it would finish the reply by itself.
            originalFetch(`${PLUGIN_BASE}/stop`, { method: 'POST', headers: script.getRequestHeaders(), body: JSON.stringify({ opId: current.opId }) }).catch(() => { });
        }, { once: true });
    }
    const routed = withHeaders(init, {
        'X-LTS-Target': path,
        'X-LTS-Op': op?.opId ?? '',
        'X-LTS-Tab': state.tabId,
        'X-LTS-Lock': canReserve ? encodeURIComponent(JSON.stringify(armed.lock)) : null,
        'X-LTS-Meta': encodeURIComponent(JSON.stringify(generationMeta(armed.type))),
    });
    log.debug('routing generation through plugin', path, op?.opId ?? '(reserving with the request)');
    requestSent(null, armed.type);
    const res = await originalFetch(`${PLUGIN_BASE}/proxy/generate`, routed);
    if (res.headers.has('X-LTS-Stream')) {
        requestSent(res.headers.get('X-LTS-Op'), armed.type);
        op = state.op;
        if (res.ok) replyStarted();
    } else if (res.status === 409) {
        let code = '';
        try { code = String((await res.clone().json())?.error ?? ''); } catch { /* ignore */ }
        if (code === 'lts-busy') {
            // Another tab got there first, or the plugin no longer knows this reservation.
            if (!state.op) {
                deny(String(st.chat.at(-1)?.is_user ? st.chat.at(-1).mes : ''));
                toast('warning', 'Another tab is already busy in this chat. Your request was not sent.');
                setTimeout(recoverFromDenial, 1500);
                return synthetic(409, { error: { message: 'This chat is busy in another tab.' } });
            }
            log.warn('the plugin lost track of this generation; generating without sync');
            dropOp();
            return originalFetch(input, init);
        }
    }
    // A reply the plugin forwarded from SillyTavern carries X-LTS-Stream, whatever its status (a provider's own
    // 404 must not be repeated). Without it, a 404 or an lts-* error means the plugin itself could not route this.
    const broken = !res.headers.has('X-LTS-Stream') && await proxyBroken(res);
    if (broken) {
        log.warn('plugin cannot route generations right now; generating without sync');
        if (op) socket.send({ t: 'lock.release', opId: op.opId, force: true });
        dropOp();
        return originalFetch(input, init);
    }
    return res;
}

/** True if a proxied save failed because of the proxy itself (not because the chat could not be saved). */
async function proxyBroken(res) {
    if (res.status === 404) return true;
    if (res.status === 502 || res.status === 503 || res.status === 504) {
        let error = null;
        try { error = await res.clone().json(); } catch { /* not JSON: a gateway answered, not SillyTavern */ }
        return !error || String(error.error || '').startsWith('lts-');
    }
    if (res.status === 500) {
        try { return String((await res.clone().json())?.error || '').startsWith('lts-'); } catch { return false; }
    }
    return false;
}

/** The chat file a save request is for (without .jsonl), or null if it can't be read. */
function saveTargetFile(path, meta) {
    const name = path.includes('/group/') ? meta?.id : meta?.file_name;
    return name === undefined || name === null ? null : String(name).replace(/\.jsonl$/, '');
}

// Chat saves from this tab are sent one at a time, so each is compared with the chat as the previous one left it.
let saveChain = Promise.resolve();
const SAVE_WAIT_MS = 30_000;

function handleSave(path, input, init) {
    const previous = saveChain;
    const run = (async () => {
        await Promise.race([previous.catch(() => {}), new Promise(resolve => setTimeout(resolve, SAVE_WAIT_MS))]);
        return doSave(path, input, init);
    })();
    saveChain = run.catch(() => {});
    return run;
}

async function doSave(path, input, init) {
    const text = await inc.requestText(init);
    const loc = text === null ? null : inc.locateChat(text);
    // The chat was closed from another tab while this tab was generating: SillyTavern saves the half-finished
    // reply as it stops, but the plugin is finishing and saving the whole reply, so that save is skipped.
    // Only saves of that one chat are skipped, and only while it is being closed.
    const skip = state.detachedSave;
    if (skip && Date.now() < skip.until && saveTargetFile(path, loc?.meta) === skip.file) {
        log.debug('skipped saving a reply that continues without this tab', skip.file);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const room = state.room;
    // What this save adds is remembered until it is confirmed, whatever happens to the page or the server meanwhile.
    const key = loc ? inc.keyFor(path, loc.meta) : null;
    const base = key ? inc.copyLines(key) : null;
    const ltsHeaders = {
        'X-LTS-Target': path,
        'X-LTS-Tab': state.tabId,
        'X-LTS-Room-Hint': room?.joined ? encodeURIComponent(room.local) : '',
        'X-LTS-Rev': room?.joined ? room.rev : '',
    };
    let plan = { key: null, final: null, body: null };
    if (loc) {
        try {
            plan = inc.planSave(path, text, loc);
        } catch (error) {
            log.debug('incremental save planning failed', error);
        }
    }
    if (key && plan.final) unsaved.remember(key, base, plan.final.lines, loc.meta, path);

    let res = null;
    let inflight = null;
    if (plan.body) {
        const headers = new Headers(init?.headers ?? {});
        headers.delete('Content-Encoding');
        headers.set('Content-Type', 'application/json');
        for (const [key, value] of Object.entries(ltsHeaders)) headers.set(key, String(value));
        headers.set('X-LTS-Inc', '1');
        inflight = { body: plan.body, headers: ltsHeaders };
        unsaved.setInflight(inflight);
        try {
            res = await originalFetch(`${PLUGIN_BASE}/proxy/save`, { method: 'POST', headers, body: plan.body, cache: 'no-cache', signal: init?.signal });
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
            log.debug('incremental save failed to send; sending the full chat', error);
            res = null;
        } finally {
            unsaved.clearInflight(inflight);
        }
        if (res && (res.status === 422 || res.status === 400 || res.status === 404)) {
            let error = {};
            try { error = await res.clone().json(); } catch { /* ignore */ }
            const code = String(error?.error || '');
            if (res.status === 422 || code.startsWith('lts-inc') || res.status === 404 || code.includes('body.chat')) {
                log.debug('incremental save refused; sending the full chat', res.status, code, error?.reason ?? '');
                if (res.status !== 422) state.features = (state.features ?? []).filter(f => f !== 'inc-save');
                inc.stats.refused++;
                inc.stats.lastReason = String(error?.reason || code || res.status);
                res = null;
            }
        } else if (res && await proxyBroken(res)) {
            res = null;
        }
        if (res) inc.stats.incremental++;
    }

    if (!res) {
        inc.stats.full++;
        if (!plan.body) inc.stats.lastReason = plan.reason ?? (plan.key && !inc.hasCopy(plan.key) ? 'no-copy' : 'no-match');
        const routed = withHeaders(init, ltsHeaders);
        try {
            res = await originalFetch(`${PLUGIN_BASE}/proxy/save`, routed);
        } catch (error) {
            log.warn('proxy save failed, falling back to direct save', error);
            return directSave(input, init, key);
        }
        if (await proxyBroken(res)) {
            // Saving a chat sends the whole chat, so repeating it directly is safe and keeps the user's work.
            log.warn('proxy save unavailable; saving directly', res.status);
            return directSave(input, init, key);
        }
    }

    const revHeader = res.headers.get('X-LTS-Rev');
    const roomHeader = res.headers.get('X-LTS-Room');
    const sizeHeader = res.headers.get('X-LTS-Size');
    if (res.status === 409) {
        let error = {};
        try { error = await res.clone().json(); } catch { /* ignore */ }
        if (String(error?.error || '').startsWith('lts-')) {
            const busy = error.error === 'lts-busy';
            if (deniedGeneration()) unsaved.forget(key); // the message goes back into the input box
            // New messages are put back into the refreshed chat (see unsaved.js); other changes can't be.
            else if (!unsaved.has(key)) toast('warning', busy
                ? 'Another tab is busy in this chat, so this change was not saved. The chat has been refreshed.'
                : 'This chat was changed in another tab, so this change was not saved. The chat has been refreshed.');
            if (room) chatSaved(room.local); // nothing more is coming for this reply
            setTimeout(() => resync(error.error), 50);
            // Tell SillyTavern the save went through so it does not show the integrity/overwrite dialog.
            return synthetic(200, { ok: true });
        }
    }
    const sameRoom = room && roomHeader === encodeURIComponent(room.local);
    if (res.ok && revHeader !== null && sameRoom) {
        room.rev = Number(revHeader);
    }
    if (res.ok && sizeHeader !== null && sameRoom) room.size = Number(sizeHeader);
    if (res.ok) {
        inc.saved(plan.key, plan.final, text, loc);
        unsaved.forget(key);
        if (sameRoom) chatSaved(room.local);
    } else if (plan.key) inc.dropCopy(plan.key);
    if (res.ok && roomHeader) confirmSaved(decodeURIComponent(roomHeader));
    return res;
}

/** Saves the way plain SillyTavern does. If that fails too, the copy and what is unsaved are kept for later. */
async function directSave(input, init, key) {
    const res = await originalFetch(input, init);
    if (res.ok && key) {
        inc.dropCopy(key);
        unsaved.forget(key);
        chatSaved(key);
    }
    return res;
}

const DOWNLOAD_TARGETS = new Set(['/api/chats/get', '/api/chats/group/get']);

/** SillyTavern downloading a chat (opening or reloading it): keep a copy for incremental saves. */
async function handleDownload(path, input, init) {
    const res = await originalFetch(input, init);
    if (res.ok && state.connected) {
        const body = init?.body;
        res.clone().text()
            .then(text => inc.onChatDownloaded(path, body, text))
            .catch(error => log.debug('chat copy failed', error));
    }
    return res;
}

export function installFetchWrapper() {
    if (installed) return;
    installed = true;
    originalFetch = window.fetch.bind(window);
    socket.setOriginalFetch(originalFetch);

    window.fetch = async function liveTabSyncFetch(input, init) {
        if (!state.active) return originalFetch(input, init);
        const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (method !== 'POST' || input instanceof Request) return originalFetch(input, init);
        const path = pathOf(input);
        if (!path) return originalFetch(input, init);
        try {
            if (GENERATE_TARGETS.has(path)) return await handleGenerate(path, input, init);
            if (SAVE_TARGETS.has(path)) return await handleSave(path, input, init);
            if (DOWNLOAD_TARGETS.has(path)) return await handleDownload(path, input, init);
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
            log.warn('wrapper error; using original fetch', error);
            return originalFetch(input, init);
        }
        const res = await originalFetch(input, init);
        if (OBSERVED.has(path) && res.ok && state.connected) {
            observe(path, init, res.clone()).catch(error => log.debug('observe failed', path, error));
        }
        return res;
    };
}

export { specKey };
