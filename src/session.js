// "Close chat in all other tabs": counts the user's other tabs, asks for confirmation, and tells them to close
// their open chat and go back to the start screen. A reply being generated in one of them carries on and is
// saved in the background. Travels over the plugin's existing tab-to-tab notices (no plugin change needed).
import { script, st } from './st.js';
import { state, log, toast, sleep } from './state.js';
import * as socket from './socket.js';
import { captureEdit, noticeCopy, closeEdit } from './editing.js';
import { detachOp } from './owner.js';

const KIND = 'session';
const PING_WAIT_MS = 600;

/** Replies to our last ping, by tab id. */
let pongs = null;
let pingId = '';

function send(action, payload = {}) {
    socket.send({ t: 'notify.entity', kind: KIND, action, id: null, payload });
}

/** Asks every other tab of this user to answer; resolves with how many there are and how many have a chat open. */
async function countOtherTabs() {
    pingId = Math.random().toString(36).slice(2);
    pongs = new Map();
    send('ping', { ping: pingId });
    await sleep(PING_WAIT_MS);
    const result = { tabs: pongs.size, inChat: [...pongs.values()].filter(p => p.inChat).length };
    pongs = null;
    return result;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export async function closeChatsInOtherTabs() {
    if (!state.active || !state.connected) {
        toast('warning', 'Not connected to the server plugin, so other tabs can\'t be reached right now.');
        return;
    }
    const { tabs, inChat } = await countOtherTabs();
    if (!tabs) {
        toast('info', 'No other tabs or devices are connected.');
        return;
    }
    if (!inChat) {
        toast('info', `${plural(tabs, 'other tab is', 'other tabs are')} connected, but none has a chat open.`);
        return;
    }
    const ctx = globalThis.SillyTavern?.getContext?.();
    const message = `<h3>Close the chat in all other tabs?</h3>
        <p>${plural(tabs, 'other tab or device is', 'other tabs or devices are')} connected; ${plural(inChat, 'has', 'have')} a chat open.
        They go back to the start screen. This tab and other users are not affected.</p>
        <p>Replies being generated in those tabs will finish and be saved in the background.</p>`;
    let confirmed = false;
    try {
        confirmed = await ctx.callGenericPopup(message, ctx.POPUP_TYPE.CONFIRM, '', { okButton: 'Close them', cancelButton: 'Cancel' });
    } catch (error) {
        log.warn('confirmation popup failed', error);
        confirmed = window.confirm(`Close the chat in all other tabs? (${tabs} connected)`);
    }
    if (!confirmed) return;
    send('close-chats');
    toast('success', `Asked ${plural(inChat, 'other tab', 'other tabs')} to close ${inChat === 1 ? 'its' : 'their'} chat.`);
}

/** Another tab asked us to close our chat. */
async function closeOwnChat() {
    if (script.getCurrentChatId() === undefined) return;
    const edit = captureEdit();

    // A reply this tab is generating carries on without it: stop listening locally (without telling the
    // plugin to stop) and don't save the half-finished text; the plugin finishes and saves the whole reply.
    const chatFile = String(script.getCurrentChatId());
    const detached = detachOp();
    if (detached) {
        state.detachedSave = { file: chatFile, until: Date.now() + 10_000 };
        try { script.stopGeneration(); } catch { /* ignore */ }
    } else if (st.isSendPress) {
        // Watching another tab's reply: nothing runs here, but SillyTavern still shows it as busy.
        try { script.stopGeneration(); } catch { /* ignore */ }
    }
    for (let i = 0; i < 50 && st.isSendPress; i++) await sleep(100);

    if (edit) closeEdit(edit.id); // while its message still exists: SillyTavern empties the chat first
    try {
        await script.closeCurrentChat();
    } catch (error) {
        log.warn('closeCurrentChat failed', error);
    }
    // Saves SillyTavern makes while stopping and closing are done; keep a short margin for a late one.
    if (detached) setTimeout(() => { if (state.detachedSave?.file === chatFile) state.detachedSave = null; }, 1500);
    const why = detached
        ? 'Your chat was closed from another tab. The reply it was generating continues and will be saved.'
        : 'Your chat was closed from another tab.';
    if (edit && edit.text !== edit.base) noticeCopy(edit.text, `${why} You were editing a message:`);
    else toast('info', why, 'Live Tab Sync', { timeOut: 8000 });
}

/** Registers the listener (called at startup, after every module has loaded). */
export function installSession() {
    socket.on('entity.changed', onNotice);
}

function onNotice(msg) {
    if (msg.kind !== KIND) return;
    const payload = msg.payload ?? {};
    if (msg.action === 'ping') {
        send('pong', { ping: payload.ping, to: msg.from, inChat: script.getCurrentChatId() !== undefined });
    } else if (msg.action === 'pong') {
        if (pongs && payload.ping === pingId && payload.to === state.tabId) pongs.set(msg.from, payload);
    } else if (msg.action === 'close-chats') {
        closeOwnChat().catch(error => log.warn('closing the chat failed', error));
    }
}
