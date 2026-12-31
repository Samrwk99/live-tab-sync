// Messages that were added to a chat here but aren't confirmed as saved yet.
//
// SillyTavern keeps a new message only in the page until its save went through. If the page is closed, the
// server stops or a save is refused in that moment, the message would be gone the next time the chat is loaded.
// So while a save is on its way, the new messages are also remembered in the browser; when the page closes they
// are sent once more in a form browsers still deliver, and if they turn out to be missing when the chat is next
// opened (or reloaded), they are put back.
import { script, st } from './st.js';
import { state, specKey, currentSpec, PLUGIN_BASE, log, toast, sleep } from './state.js';
import * as socket from './socket.js';
import * as inc from './inc-save.js';
import { noticeCopy } from './editing.js';

const STORE_KEY = 'lts-unsaved';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_CHARS = 512 * 1024;
/** Another page's record this young may simply still be on its way. */
const OTHER_PAGE_WAIT_MS = 15_000;
/** Browsers deliver at most 64 KB from a page that is closing. */
const KEEPALIVE_BYTES = 60_000;

/** room key -> { lines, baseCount, last, meta, path, page, at } */
const records = new Map();
/** The save request on its way right now: { key, body, headers } */
let inflight = null;

function readStore() {
    try {
        const all = JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}');
        return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
    } catch {
        return {};
    }
}

function writeStore(change) {
    try {
        const all = readStore();
        change(all);
        for (const [key, record] of Object.entries(all)) {
            if (!record || Date.now() - (Number(record.at) || 0) > MAX_AGE_MS) delete all[key];
        }
        if (Object.keys(all).length) localStorage.setItem(STORE_KEY, JSON.stringify(all));
        else localStorage.removeItem(STORE_KEY);
    } catch (error) {
        log.debug('remembering an unsaved message failed', error);
    }
}

function identity(message) {
    return message ? { date: String(message.send_date ?? ''), user: !!message.is_user, name: String(message.name ?? '') } : null;
}

function same(message, who) {
    return !!message && !!who && String(message.send_date ?? '') === who.date && !!message.is_user === who.user && String(message.name ?? '') === who.name;
}

function parse(line) {
    try { return JSON.parse(line); } catch { return null; }
}

/**
 * Remembers what a chat has here beyond what the server is known to have.
 * base: the server's lines (header first) as last seen; lines: the chat as it is here, in the same form.
 */
export function remember(key, base, lines, meta, path) {
    if (!key || !base || !lines || lines.length <= base.length) return;
    for (let i = 1; i < base.length; i++) if (base[i] !== lines[i] && i < base.length - 1) return;
    const added = lines.slice(base.length);
    if (added.reduce((sum, line) => sum + line.length, 0) > MAX_CHARS) return;
    const record = { lines: added, baseCount: base.length - 1, last: identity(parse(base[base.length - 1])), meta, path, page: state.instance, epoch: state.epoch, rev: state.room?.local === key ? state.room.rev : null, at: Date.now() };
    if (base.length === 1) record.last = null;
    records.set(key, record);
    writeStore(all => { all[key] = record; });
}

export function forget(key) {
    if (!key) return;
    records.delete(key);
    if (localStorage.getItem(STORE_KEY)?.includes(JSON.stringify(key))) writeStore(all => { delete all[key]; });
}

export function has(key) {
    return records.has(key);
}

export function setInflight(value) {
    inflight = value;
}

export function clearInflight(value) {
    if (inflight === value) inflight = null;
}

/** Before the chat is reloaded: anything in the page that the server doesn't have yet is remembered. */
export function captureLocal() {
    const key = specKey(currentSpec());
    const base = inc.copyLines(key);
    if (!key || !base || state.live || st.chat.length < base.length) return;
    // Compare by identity: SillyTavern may add fields to a message when it loads it.
    const last = parse(base[base.length - 1]);
    if (base.length > 1 && !same(st.chat[base.length - 2], identity(last))) return;
    const local = st.chat.map(message => JSON.stringify(message));
    remember(key, base, [base[0], ...base.slice(1), ...local.slice(base.length - 1)], records.get(key)?.meta ?? null, records.get(key)?.path ?? null);
}

function present(message) {
    if (st.chat.some(m => same(m, identity(message)))) return true;
    if (message.is_user) return false;
    // A reply the plugin finished and saved itself: same place, same beginning.
    const start = String(message.mes ?? '').trim().slice(0, 60);
    return !start || start === '...' || st.chat.slice(-6).some(m => !m.is_user && String(m.mes ?? '').trim().startsWith(start.slice(0, 30)));
}

/** The chat changed: if it now holds what another (closed) page left as unsaved, that is settled. */
export function noteChat(key) {
    let raw = null;
    try { raw = localStorage.getItem(STORE_KEY); } catch { return; }
    if (!raw || !raw.includes(JSON.stringify(key))) return;
    const record = readStore()[key];
    if (record?.page !== state.instance && record?.lines?.map(parse).every(message => !message || present(message))) forget(key);
}

let restoring = false;

/** Puts remembered messages back if the chat, as loaded from the server, doesn't have them. */
export async function restore() {
    const key = state.room?.local;
    if (!key || restoring) return;
    let record = records.get(key) ?? readStore()[key];
    if (!record || !Array.isArray(record.lines)) return;
    restoring = true;
    try {
        const ready = () => state.connected && state.room?.joined && !state.room.busy && !state.room.pending && !state.op && !st.isSendPress && !script.isChatSaving && !state.reloading;
        const until = Date.now() + 120_000;
        for (;;) {
            if (state.room?.local !== key || Date.now() > until) return; // still remembered: tried again next time
            if (ready() && (record.page === state.instance || Date.now() - record.at > OTHER_PAGE_WAIT_MS)) break;
            await sleep(200);
        }
        record = records.get(key) ?? readStore()[key];
        if (!record) return; // saved meanwhile
        const missing = record.lines.map(parse).filter(message => message && !present(message));
        if (!missing.length) return forget(key);
        const last = st.chat[record.baseCount - 1];
        const intact = record.baseCount === 0 || same(last, record.last);
        // Revisions only count up while the server runs: a different one means the chat was changed since, for
        // example because the message did get saved and was then deleted somewhere else.
        const continued = st.chat.length > record.baseCount || (record.epoch === state.epoch && record.rev !== null && record.rev !== state.room.rev);
        if (!intact || (continued && record.page !== state.instance)) {
            // The chat went on without it, so adding it now would put it in the wrong place.
            forget(key);
            const text = missing.filter(m => m.is_user).map(m => m.mes).join('\n\n');
            if (text) noticeCopy(text, 'A message you sent was never saved, and this chat has changed since.');
            return;
        }
        log.info(`putting back ${missing.length} message(s) that had not been saved`);
        for (const message of missing) {
            st.chat.push(message);
            script.addOneMessage(message, { scroll: true, forceId: st.chat.length - 1 });
        }
        script.showSwipeButtons();
        await script.saveChatConditional();
        toast('info', missing.length === 1 ? 'A message that had not been saved yet was put back.' : `${missing.length} messages that had not been saved yet were put back.`);
    } catch (error) {
        log.warn('putting back unsaved messages failed', error);
    } finally {
        restoring = false;
    }
}

/** The page is closing or going to the background: send what isn't confirmed saved in a way that still arrives. */
function flush() {
    if (!state.active) return;
    const post = (body, headers) => {
        if (new Blob([body]).size > KEEPALIVE_BYTES) return;
        socket.getOriginalFetch()(`${PLUGIN_BASE}/proxy/save`, {
            method: 'POST', keepalive: true, headers: { ...script.getRequestHeaders(), ...headers, 'Content-Type': 'application/json', 'X-LTS-Final': '1' }, body,
        }).catch(() => { });
    };
    // Whichever of the two copies arrives second is refused by the plugin (its starting point is gone).
    if (inflight) return post(inflight.body, inflight.headers);
    const key = state.room?.local;
    const record = key ? records.get(key) : null;
    if (!record?.meta || record.page !== state.instance) return;
    const body = inc.appendBody(key, record.meta, record.lines, record.baseCount + 1);
    if (body) post(body, { 'X-LTS-Target': record.path, 'X-LTS-Tab': state.tabId, 'X-LTS-Room-Hint': encodeURIComponent(key), 'X-LTS-Rev': String(state.room.rev) });
}

export function installUnsaved() {
    window.addEventListener('pagehide', () => {
        flush();
        socket.sendBye();
    });
    // Phones often end a page in the background without telling it.
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flush();
    });
}
