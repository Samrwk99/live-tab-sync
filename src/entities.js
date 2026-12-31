// Everything that is not chat messages: lists of characters, groups, chats, presets, World Info and
// Quick Replies, kick rules, and the small allow-list of live settings keys.
import { script, st, worldInfo, presetManager, extensions, powerUser, backgrounds } from './st.js';
import { state, settings, specKey, log, toast, sleep } from './state.js';
import * as socket from './socket.js';
import { fire } from './api.js';
import * as lists from './lists.js';
import { isOwnSettingsPath, mirrorOwnSettings, settingsSaved } from './settings-mirror.js';
import { hashLineInto } from './line-hash.js';
import { captureEdit, closeEdit } from './editing.js';

const timers = new Map();

function debounce(key, fn, ms = 400) {
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => {
        timers.delete(key);
        Promise.resolve().then(fn).catch(error => log.warn(`refresh ${key} failed`, error));
    }, ms));
}

// ------------------------------------------------------------------ reading request bodies

async function readJsonBody(init) {
    const body = init?.body;
    if (body === undefined || body === null) return null;
    if (typeof body === 'string') {
        try { return JSON.parse(body); } catch { return null; }
    }
    if (body instanceof FormData) {
        const out = {};
        for (const [key, value] of body.entries()) {
            if (typeof value === 'string') out[key] = value;
        }
        return out;
    }
    let bytes = null;
    if (body instanceof Uint8Array) bytes = body;
    else if (body instanceof ArrayBuffer) bytes = new Uint8Array(body);
    else if (body instanceof Blob) bytes = new Uint8Array(await body.arrayBuffer());
    if (!bytes) return null;
    const encoding = new Headers(init.headers ?? {}).get('Content-Encoding');
    try {
        let text;
        if (encoding === 'gzip' && typeof DecompressionStream !== 'undefined') {
            const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
            text = await new Response(stream).text();
        } else {
            text = new TextDecoder().decode(bytes);
        }
        return JSON.parse(text);
    } catch {
        return null;
    }
}

async function readJsonResponse(res) {
    try {
        const text = await res.text();
        try { return JSON.parse(text); } catch { return text; }
    } catch {
        return null;
    }
}

function stripJsonl(name) {
    return String(name ?? '').replace(/\.jsonl$/i, '');
}

const suppressed = new Map();
const lastSent = new Map();

/** While we apply a change that came from another tab, don't echo the resulting saves back. */
function suppress(kind, ms = 2000) {
    suppressed.set(kind, Date.now() + ms);
}

function notify(kind, action, extra = {}) {
    if ((suppressed.get(kind) ?? 0) > Date.now()) return;
    const key = `${kind}|${action}|${extra.id ?? ''}`;
    const fingerprint = JSON.stringify(extra.payload ?? null);
    if (action === 'saved' && lastSent.get(key) === fingerprint) return;
    lastSent.set(key, fingerprint);
    socket.send({ t: 'notify.entity', kind, action, ...extra });
}

// ------------------------------------------------------------------ outgoing notices (observed requests)

export async function observe(path, init, res) {
    const body = await readJsonBody(init);
    const data = await readJsonResponse(res);
    switch (path) {
        case '/api/characters/create':
        case '/api/characters/import':
        case '/api/characters/duplicate':
            return notify('character', 'added', { id: typeof data === 'string' ? data : (data?.file_name ?? data?.path ?? null) });
        case '/api/characters/edit':
        case '/api/characters/edit-avatar': {
            const newImage = path === '/api/characters/edit-avatar'
                || (typeof FormData !== 'undefined' && init?.body instanceof FormData && init.body.get('avatar') instanceof Blob);
            return notify('character', 'changed', { id: body?.avatar_url ?? null, payload: { avatarChanged: newImage } });
        }
        case '/api/characters/edit-attribute':
            return notify('character', 'changed', { id: body?.avatar_url ?? null });
        case '/api/characters/merge-attributes':
            return notify('character', 'changed', { id: body?.avatar ?? body?.avatar_url ?? null });
        case '/api/characters/rename':
            return notify('character', 'renamed', { id: body?.avatar_url ?? null, newId: data?.avatar ?? null });
        case '/api/characters/delete':
            return notify('character', 'deleted', { id: body?.avatar_url ?? null });
        case '/api/groups/create':
            return notify('group', 'added', { id: data?.id ?? null });
        case '/api/groups/edit':
            return notify('group', 'changed', { id: body?.id ?? null });
        case '/api/groups/delete':
            return notify('group', 'deleted', { id: body?.id ?? null });
        case '/api/chats/rename': {
            const oldName = stripJsonl(body?.original_file);
            const newName = stripJsonl(data?.sanitizedFileName ?? body?.renamed_file);
            const isGroup = !!body?.is_group;
            const room = isGroup ? { type: 'g', id: oldName } : { type: 'c', avatar: body?.avatar_url, file: oldName };
            const newRoom = isGroup ? { type: 'g', id: newName } : { type: 'c', avatar: body?.avatar_url, file: newName };
            return notify(isGroup ? 'groupChat' : 'chat', 'renamed', { payload: { room, newRoom } });
        }
        case '/api/chats/delete': {
            const room = { type: 'c', avatar: body?.avatar_url, file: stripJsonl(body?.chatfile) };
            return notify('chat', 'deleted', { payload: { room } });
        }
        case '/api/chats/group/delete':
            return notify('groupChat', 'deleted', { payload: { room: { type: 'g', id: String(body?.id ?? '') } } });
        case '/api/chats/import':
        case '/api/chats/group/import':
            return notify('chat', 'added', {});
        case '/api/presets/save':
            return notify(`preset:${body?.apiId}`, 'saved', { id: data?.name ?? body?.name, payload: { name: data?.name ?? body?.name, preset: body?.preset } });
        case '/api/presets/restore':
            if (data?.preset) return notify(`preset:${body?.apiId}`, 'saved', { id: body?.name, payload: { name: body?.name, preset: data.preset } });
            return;
        case '/api/presets/delete':
            return notify(`preset:${body?.apiId}`, 'deleted', { id: body?.name, payload: { name: body?.name } });
        case '/api/worldinfo/edit':
            return notify('worldinfo', 'saved', { id: body?.name, payload: { name: body?.name, data: body?.data } });
        case '/api/worldinfo/delete':
            return notify('worldinfo', 'deleted', { id: body?.name, payload: { name: body?.name } });
        case '/api/worldinfo/import':
            return notify('worldinfo', 'added', { id: data?.name ?? null, payload: { name: data?.name ?? null } });
        case '/api/quick-replies/save':
            return notify('quickreply', 'saved', { id: body?.name, payload: body });
        case '/api/quick-replies/delete':
            return notify('quickreply', 'deleted', { id: body?.name, payload: { name: body?.name } });
        case '/api/settings/save':
            settingsSaved(body);
            mirrorOwnSettings();
            return sendLiveSettings(body);
        case '/api/backgrounds/upload':
        case '/api/backgrounds/delete':
        case '/api/backgrounds/rename':
            return notify('backgrounds', 'changed');
        case '/api/avatars/upload':
            return notify('persona', 'saved', { id: data?.path ?? null });
        case '/api/avatars/delete':
            return notify('persona', 'deleted', { id: body?.avatar ?? null });
        default:
            return;
    }
}

// ------------------------------------------------------------------ live settings keys

function getPath(root, path) {
    return path.split('.').reduce((obj, key) => (obj == null ? undefined : obj[key]), root);
}

function setPath(root, path, value) {
    const keys = path.split('.');
    let obj = root;
    for (let i = 0; i < keys.length - 1; i++) {
        if (obj[keys[i]] == null || typeof obj[keys[i]] !== 'object') obj[keys[i]] = {};
        obj = obj[keys[i]];
    }
    obj[keys[keys.length - 1]] = value;
}

/**
 * For each live key: the value (canonical JSON) this tab last sent or received, i.e. what the other tabs have.
 * Only keys that differ are sent, so a tab that missed a change can't send an old value back for a setting it
 * didn't change itself.
 */
const liveSeen = new Map();
let liveConnectedBefore = false;
let liveCatchUpTimer = null;

/**
 * Each change says which value it was made from (by hash), in a reserved entry that older tabs ignore. When two
 * tabs change the same setting at the same moment, each tab merges both changes the same way (for example both
 * new Data Bank documents are kept) and sends the result, so every tab ends up with the same value.
 */
const BASES_ENTRY = '#bases';
const HISTORY_SIZE = 16;
/** key -> Map(hash -> canonical JSON) of recent values, to find what a change was made from. */
const liveHistory = new Map();

const liveRoots = () => ({ extension_settings: st.extensionSettings, power_user: powerUser.power_user });

function liveKeys() {
    return (settings().liveKeys ?? []).filter(key => !isOwnSettingsPath(key));
}

function plainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sortKeys(value) {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (plainObject(value)) {
        const out = {};
        for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
        return out;
    }
    return value;
}

/** JSON with object keys sorted, so equal values compare equal whatever their key order. */
function canonical(value) {
    return value === undefined ? undefined : JSON.stringify(sortKeys(value));
}

function hashOf(canon) {
    const a = [];
    const b = [];
    hashLineInto(String(canon), a, b, 0);
    return `${a[0].toString(36)}.${b[0].toString(36)}.${String(canon).length.toString(36)}`;
}

function remember(key, canon) {
    if (canon === undefined) return null;
    let history = liveHistory.get(key);
    if (!history) liveHistory.set(key, history = new Map());
    const id = hashOf(canon);
    history.delete(id);
    history.set(id, canon);
    while (history.size > HISTORY_SIZE) history.delete(history.keys().next().value);
    return id;
}

/** Identity of a list entry for merging: its url or id if it has one, otherwise its content. */
function entryId(entry) {
    if (plainObject(entry)) {
        if (typeof entry.url === 'string') return `u:${entry.url}`;
        if (typeof entry.id === 'string' || typeof entry.id === 'number') return `i:${entry.id}`;
    }
    return `j:${canonical(entry)}`;
}

function byId(list) {
    const map = new Map();
    for (const entry of list) {
        const id = entryId(entry);
        if (map.has(id)) return null;
        map.set(id, entry);
    }
    return map;
}

/**
 * Three-way merge of a value changed in two tabs from the same starting value. Symmetric: both tabs get the
 * same result. Entries added on either side are kept, entries removed on either side are removed; when both
 * changed the same plain value differently, the same one of the two wins everywhere.
 */
export function mergeLive(base, local, remote) {
    const cb = canonical(base);
    const cl = canonical(local);
    const cr = canonical(remote);
    if (cl === cr) return local;
    if (cb === cl) return remote;
    if (cb === cr) return local;
    if (plainObject(local) && plainObject(remote) && (base === undefined || plainObject(base))) {
        const from = base ?? {};
        const out = {};
        const keys = [...new Set([...Object.keys(from), ...Object.keys(local), ...Object.keys(remote)])].sort();
        for (const key of keys) {
            const value = mergeLive(from[key], local[key], remote[key]);
            if (value !== undefined) out[key] = value;
        }
        return out;
    }
    if (Array.isArray(local) && Array.isArray(remote) && (base === undefined || Array.isArray(base))) {
        const baseMap = byId(base ?? []);
        const localMap = byId(local);
        const remoteMap = byId(remote);
        if (baseMap && localMap && remoteMap) {
            const out = [];
            for (const [id, entry] of baseMap) {
                if (localMap.has(id) && remoteMap.has(id)) out.push(mergeLive(entry, localMap.get(id), remoteMap.get(id)));
            }
            const added = [...new Set([...localMap.keys(), ...remoteMap.keys()])].filter(id => !baseMap.has(id)).sort();
            for (const id of added) {
                const l = localMap.get(id);
                const r = remoteMap.get(id);
                out.push(l !== undefined && r !== undefined ? mergeLive(undefined, l, r) : (l ?? r));
            }
            return out;
        }
    }
    return (cl ?? '') > (cr ?? '') ? local : remote;
}

/**
 * Makes target equal to source, changing the existing arrays and objects rather than replacing them, and
 * returns the value to store. SillyTavern code that's busy (for example a Data Bank upload still in progress)
 * may hold on to a list and add to it when it finishes; replacing the list would lose that addition.
 */
function assignInPlace(target, source) {
    if (Array.isArray(target) && Array.isArray(source)) {
        const pool = new Map();
        target.forEach((entry, index) => {
            const id = plainObject(entry) || Array.isArray(entry) ? entryId(entry) : null;
            if (id && !pool.has(id)) pool.set(id, entry);
            else if (id === null) pool.set(`#${index}`, entry);
        });
        const next = source.map((entry, index) => {
            const old = plainObject(entry) || Array.isArray(entry) ? pool.get(entryId(entry)) : undefined;
            return old !== undefined ? assignInPlace(old, entry) : structuredClone(entry);
        });
        target.splice(0, target.length, ...next);
        return target;
    }
    if (plainObject(target) && plainObject(source)) {
        for (const key of Object.keys(target)) if (!Object.hasOwn(source, key)) delete target[key];
        for (const [key, value] of Object.entries(source)) {
            target[key] = Object.hasOwn(target, key) ? assignInPlace(target[key], value) : structuredClone(value);
        }
        return target;
    }
    return structuredClone(source);
}

/** What this tab holds for a live key now (canonical JSON), or undefined. */
function localLiveJson(key) {
    const [rootName, ...rest] = key.split('.');
    const root = liveRoots()[rootName];
    if (!root || !rest.length) return undefined;
    return canonical(getPath(root, rest.join('.')));
}

/** Records what this tab started with, so its first save only sends what it changed. */
export function startLiveSettings() {
    for (const key of liveKeys()) {
        const json = localLiveJson(key);
        if (json !== undefined) {
            liveSeen.set(key, json);
            remember(key, json);
        }
    }
    socket.onConnect(() => {
        if (liveConnectedBefore) {
            // Changes from other tabs may have been missed while offline: catch up from disk.
            clearTimeout(liveCatchUpTimer);
            liveCatchUpTimer = setTimeout(() => { catchUpLiveSettings().catch(error => log.debug('live settings catch-up failed', error)); }, 2500);
        }
        liveConnectedBefore = true;
    });
}

/** Sends live values, each with the value it was made from. */
function sendLiveValues(values, bases) {
    if (!Object.keys(values).length) return;
    socket.send({ t: 'settings.live', values: { ...values, [BASES_ENTRY]: bases } });
}

function sendLiveSettings(body) {
    if (!body || typeof body !== 'object') return;
    const values = {};
    const bases = {};
    for (const key of liveKeys()) {
        const value = getPath(body, key);
        if (value === undefined) continue;
        const json = canonical(value);
        const before = liveSeen.get(key);
        if (before === json) continue;
        if (before !== undefined) bases[key] = remember(key, before);
        liveSeen.set(key, json);
        remember(key, json);
        values[key] = value;
    }
    sendLiveValues(values, bases);
}

/**
 * Takes values set in another tab (or saved while this tab was offline). Returns the keys that changed here.
 * bases: for each key, the hash of the value the other tab changed (missing from older tabs and from disk).
 */
function applyLiveValues(values, bases = null) {
    const roots = liveRoots();
    const changed = [];
    const resend = {};
    const resendBases = {};
    for (const [key, value] of Object.entries(values ?? {})) {
        if (key === BASES_ENTRY || isOwnSettingsPath(key) || !(settings().liveKeys ?? []).includes(key)) continue;
        const [rootName, ...rest] = key.split('.');
        const root = roots[rootName];
        if (!root || !rest.length || value === undefined) continue;
        const path = rest.join('.');
        const current = getPath(root, path);
        const localJson = canonical(current);
        const remoteJson = canonical(value);
        const remoteId = remember(key, remoteJson);
        let result = value;
        const baseId = bases && typeof bases === 'object' ? bases[key] : undefined;
        const baseJson = typeof baseId === 'string' ? liveHistory.get(key)?.get(baseId) : undefined;
        if (localJson !== remoteJson && baseJson !== undefined && baseJson !== localJson) {
            // Both tabs changed this setting from the same value: keep both changes.
            result = mergeLive(JSON.parse(baseJson), current, value);
            const resultJson = canonical(result);
            if (resultJson !== remoteJson) {
                resend[key] = result;
                resendBases[key] = remoteId;
            }
            log.debug('merged changes made in two tabs at once:', key);
        }
        const resultJson = canonical(result);
        liveSeen.set(key, resultJson);
        remember(key, resultJson);
        if (resultJson === localJson) continue;
        setPath(root, path, assignInPlace(current, result));
        changed.push(key);
    }
    if (changed.length) {
        refreshAuthorsNoteUi();
        if (changed.some(k => k.startsWith('power_user.persona') || k === 'power_user.default_persona')) {
            debounce('personas', refreshPersonas, 300);
        }
        if (changed.some(k => k.includes('attachments'))) refreshDataBank();
    }
    if (Object.keys(resend).length) {
        sendLiveValues(resend, resendBases);
        // The merged value is new: save it, or the disk keeps only one tab's change.
        script.saveSettingsDebounced();
    }
    return changed;
}

socket.on('settings.live', (msg) => {
    const { [BASES_ENTRY]: bases, ...values } = msg.values ?? {};
    if (applyLiveValues(values, bases).length) fire('settings-live', values);
});

/** After a reconnect: take what other tabs saved for the live keys while this tab was offline. */
async function catchUpLiveSettings() {
    if (!socket.isOpen()) return;
    const res = await socket.getOriginalFetch()('/api/settings/get', { method: 'POST', headers: script.getRequestHeaders(), body: '{}' });
    if (!res.ok) return;
    const disk = JSON.parse((await res.json())?.settings ?? 'null');
    if (!disk || typeof disk !== 'object') return;
    const values = {};
    for (const key of liveKeys()) {
        const local = localLiveJson(key);
        // Changed here and not sent yet: this tab's value is newer than the disk copy.
        if (local !== liveSeen.get(key)) continue;
        const value = getPath(disk, key);
        if (value !== undefined && canonical(value) !== local) values[key] = value;
    }
    const changed = applyLiveValues(values);
    if (changed.length) {
        log.debug('live settings caught up from disk:', changed.join(', '));
        fire('settings-live', values);
    }
}

/** Redraws SillyTavern's Data Bank window if it's open (it redraws when its search box changes). */
export function refreshDataBank() {
    for (const input of document.querySelectorAll('.attachmentSearch')) {
        try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch { /* ignore */ }
    }
}

/** Mirrors authors-note.js loadSettings() for the fields we sync, without emitting events. */
export function refreshAuthorsNoteUi() {
    try {
        const note = st.extensionSettings.note ?? {};
        const meta = st.chatMetadata ?? {};
        $('#extension_floating_default').val(note.default ?? '');
        $('#extension_default_depth').val(note.defaultDepth);
        $('#extension_default_interval').val(note.defaultInterval);
        $('#extension_default_role').val(note.defaultRole);
        $(`input[name="extension_default_position"][value="${note.defaultPosition}"]`).prop('checked', true);
        $('#extension_floating_allow_wi_scan').prop('checked', note.allowWIScan ?? false);
        if (meta.note_prompt !== undefined) $('#extension_floating_prompt').val(meta.note_prompt);
        if (meta.note_interval !== undefined) $('#extension_floating_interval').val(meta.note_interval);
        if (meta.note_depth !== undefined) $('#extension_floating_depth').val(meta.note_depth);
        if (meta.note_role !== undefined) $('#extension_floating_role').val(meta.note_role);
        if (meta.note_position !== undefined) $(`input[name="extension_floating_position"][value="${meta.note_position}"]`).prop('checked', true);
        const chid = st.thisChid;
        if (chid !== undefined && Array.isArray(note.chara) && st.characters[chid]) {
            const fileName = String(st.characters[chid].avatar).replace(/\.[^.]+$/, '');
            const charaNote = note.chara.find(e => e.name === fileName);
            $('#extension_floating_chara').val(charaNote ? charaNote.prompt : '');
            $('#extension_use_floating_chara').prop('checked', charaNote ? charaNote.useChara : false);
        }
    } catch (error) {
        log.debug('AN refresh failed', error);
    }
}

// ------------------------------------------------------------------ personas

async function refreshPersonas() {
    try {
        const personas = await import('../../../../personas.js');
        // Re-renders the persona list only; this tab's selected persona is left alone.
        await personas.getUserAvatars(true);
    } catch (error) {
        log.debug('persona refresh failed', error);
    }
}

// ------------------------------------------------------------------ kicks

async function kick(message) {
    log.info('kicked:', message);
    if (state.op || st.isSendPress) {
        try { script.stopGeneration(); } catch { /* ignore */ }
        for (let i = 0; i < 40 && st.isSendPress; i++) await sleep(100);
    }
    const edit = captureEdit();
    if (edit) closeEdit(edit.id); // while its message still exists: SillyTavern empties the chat first
    try {
        await script.closeCurrentChat();
    } catch (error) {
        log.warn('closeCurrentChat failed', error);
    }
    toast('warning', message, 'Live Tab Sync', { timeOut: 8000 });
    fire('kicked', { message });
}

function inRoom(spec) {
    return !!spec && state.room?.local === specKey(spec);
}

// ------------------------------------------------------------------ presets

function presetLists(apiId) {
    const manager = presetManager.getPresetManager(apiId);
    if (!manager) return null;
    const list = manager.getPresetList();
    return { manager, ...list, keyed: manager.isKeyedApi(), advanced: manager.isAdvancedFormatting() };
}

function applyPresetSaved(apiId, name, preset) {
    const lists = presetLists(apiId);
    if (!lists || !name || !preset) return;
    const { manager, presets, keyed } = lists;
    const select = $(manager.select);
    const selectedName = manager.getSelectedPresetName();
    if (keyed) {
        const names = lists.advanced ? presets.map(p => p?.name) : lists.preset_names;
        const index = names.indexOf(name);
        if (index >= 0) {
            presets[index] = preset;
        } else {
            presets.push(preset);
            if (!lists.advanced) lists.preset_names.push(name);
            select.append($('<option></option>', { value: name, text: name }));
        }
    } else {
        const names = lists.preset_names;
        if (Object.hasOwn(names, name)) {
            presets[names[name]] = preset;
        } else {
            presets.push(preset);
            names[name] = presets.length - 1;
            select.append($('<option></option>', { value: presets.length - 1, text: name }));
        }
    }
    if (selectedName === name) {
        // Our selected preset was edited elsewhere: re-apply its new contents.
        select.trigger('change');
        toast('info', `Preset "${name}" was updated in another tab.`);
    }
}

function applyPresetDeleted(apiId, name) {
    const lists = presetLists(apiId);
    if (!lists || !name) return;
    const { manager, presets, keyed } = lists;
    const select = $(manager.select);
    const wasSelected = manager.getSelectedPresetName() === name;
    if (keyed) {
        const names = lists.advanced ? presets.map(p => p?.name) : lists.preset_names;
        const index = names.indexOf(name);
        if (index < 0) return;
        select.find('option').filter((_, o) => $(o).val() === name).remove();
        presets.splice(index, 1);
        if (!lists.advanced) lists.preset_names.splice(index, 1);
    } else {
        const names = lists.preset_names;
        if (!Object.hasOwn(names, name)) return;
        select.find(`option[value="${names[name]}"]`).remove();
        delete names[name];
    }
    if (wasSelected) {
        const first = select.find('option').first();
        if (first.length) {
            select.val(first.val()).trigger('change');
            toast('warning', `Preset "${name}" was deleted in another tab; switched to "${first.text()}".`);
        }
    }
}

// ------------------------------------------------------------------ World Info

async function applyWorldInfo(action, payload) {
    const name = payload?.name;
    const editorSelected = $('#world_editor_select option:selected').text();
    if (action === 'deleted') {
        if (name) {
            worldInfo.worldInfoCache.delete(name);
            const active = st.selectedWorldInfo;
            const idx = Array.isArray(active) ? active.indexOf(name) : -1;
            if (idx >= 0) active.splice(idx, 1);
        }
        await worldInfo.updateWorldInfoList();
        if (name && editorSelected === name) $('#world_editor_select').val('').trigger('change');
        return;
    }
    if (action === 'saved' && name && payload?.data) {
        worldInfo.worldInfoCache.set(name, structuredClone(payload.data));
    } else if (name) {
        worldInfo.worldInfoCache.delete(name);
    }
    if (!name || !(st.worldNames ?? []).includes(name)) await worldInfo.updateWorldInfoList();
    if (name && editorSelected === name) worldInfo.reloadEditor?.(name);
}

// ------------------------------------------------------------------ Quick Replies

let qr = null;
async function qrModules() {
    if (qr) return qr;
    try {
        const [setMod, qrMod] = await Promise.all([
            import('../../../quick-reply/src/QuickReplySet.js'),
            import('../../../quick-reply/src/QuickReply.js'),
        ]);
        qr = { QuickReplySet: setMod.QuickReplySet, QuickReply: qrMod.QuickReply };
    } catch (error) {
        log.debug('Quick Reply modules unavailable', error);
        qr = { QuickReplySet: null, QuickReply: null };
    }
    return qr;
}

async function applyQuickReply(action, payload) {
    const { QuickReplySet, QuickReply } = await qrModules();
    if (!QuickReplySet || !payload?.name) return;
    const existing = QuickReplySet.get(payload.name);
    if (action === 'deleted') {
        if (existing) {
            existing.unrender?.();
            const idx = QuickReplySet.list.indexOf(existing);
            if (idx >= 0) QuickReplySet.list.splice(idx, 1);
            existing.isDeleted = true;
        }
    } else if (action === 'saved') {
        if (existing && JSON.stringify(existing) === JSON.stringify(payload)) return;
        const data = structuredClone(payload);
        const qrList = Array.isArray(data.qrList) ? data.qrList : [];
        if (existing) {
            for (const key of ['disableSend', 'placeBeforeInput', 'injectInput', 'color', 'onlyBorderColor', 'idIndex']) {
                if (data[key] !== undefined) existing[key] = data[key];
            }
            existing.qrList = qrList.map(item => QuickReply.from(item));
            existing.init?.();
        } else {
            const set = QuickReplySet.from({ ...data });
            set.qrList = qrList.map(item => QuickReply.from(item));
            set.init?.();
            QuickReplySet.list.push(set);
        }
    }
    try {
        const api = globalThis.quickReplyApi;
        api?.settingsUi?.rerender?.();
        api?.settings?.onSave?.();
    } catch (error) {
        log.debug('QR rerender failed', error);
    }
}

// ------------------------------------------------------------------ incoming notices

socket.on('entity.changed', async (msg) => {
    const { kind, action, id, newId, payload } = msg;
    log.debug('entity.changed', kind, action, id);
    if (kind === 'quickreply' || kind === 'worldinfo' || kind.startsWith('preset:')) suppress(kind, 1500);
    if (action === 'saved' && payload) lastSent.set(`${kind}|${action}|${id ?? ''}`, JSON.stringify(payload));

    if (kind === 'chat' || kind === 'groupChat') {
        // Lists first (instant), then close this tab's chat if it was the one renamed or deleted.
        if (action === 'renamed') lists.chatRenamed(payload?.room, payload?.newRoom);
        else if (action === 'deleted') lists.chatDeleted(payload?.room);
        if (action === 'renamed' && inRoom(payload?.room)) {
            const newName = payload?.newRoom?.type === 'g' ? payload.newRoom.id : payload?.newRoom?.file;
            await kick(`This chat was renamed in another tab${newName ? ` to "${newName}"` : ''}.`);
        } else if (action === 'deleted' && inRoom(payload?.room)) {
            await kick('This chat was deleted in another tab.');
        }
        if (kind === 'groupChat' && (action === 'renamed' || action === 'deleted')) lists.groupsChanged();
        return;
    }

    if (kind === 'character') {
        const selectedAvatar = st.thisChid !== undefined ? st.characters[st.thisChid]?.avatar : null;
        if ((action === 'deleted' || action === 'renamed') && id && selectedAvatar === id) {
            await kick(action === 'deleted'
                ? 'This character was deleted in another tab.'
                : `This character was renamed in another tab${newId ? ` (now "${String(newId).replace(/\.png$/, '')}")` : ''}.`);
        }
        if (action === 'changed') lists.characterChanged(id, { avatarChanged: !!payload?.avatarChanged });
        else if (action === 'added') lists.characterAdded(id);
        else if (action === 'renamed') lists.characterRenamed(id, newId);
        else if (action === 'deleted') lists.characterDeleted(id);
        else if (action === 'external') lists.characterExternal(id);
        return;
    }

    if (kind === 'backgrounds') {
        // A background was uploaded, deleted or renamed in another tab: reload the list (the selection stays).
        debounce('backgrounds', () => backgrounds.getBackgrounds?.().catch?.(error => log.debug('background list reload failed', error)), 300);
        return;
    }

    if (kind === 'group') {
        if (action === 'deleted' && id && st.selectedGroup === id) {
            await kick('This group was deleted in another tab.');
        }
        lists.groupsChanged();
        return;
    }

    if (kind.startsWith('preset:')) {
        const apiId = kind.slice('preset:'.length);
        if (action === 'saved') applyPresetSaved(apiId, payload?.name, payload?.preset);
        else if (action === 'deleted') applyPresetDeleted(apiId, payload?.name);
        else if (action === 'external') toast('info', 'Presets changed on disk. Reload the page to see them.', 'Live Tab Sync', { timeOut: 3000 });
        return;
    }

    if (kind === 'worldinfo') {
        const name = payload?.name ?? (typeof id === 'string' ? id.replace(/\.json$/, '') : null);
        debounce(`wi:${name}`, () => applyWorldInfo(action === 'external' ? 'changed' : action, { ...payload, name }), 150);
        return;
    }

    if (kind === 'persona') {
        debounce('personas', refreshPersonas, 500);
        return;
    }

    if (kind === 'quickreply') {
        if (action === 'external') return;
        debounce(`qr:${payload?.name}`, () => applyQuickReply(action, payload), 150);
    }
});

socket.on('chatlist.changed', (msg) => {
    lists.chatActivity(msg.room, msg.info ?? null, !!msg.deleted);
});

export { extensions };
