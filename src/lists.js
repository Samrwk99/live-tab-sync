// In-place updates of SillyTavern's lists when something changes in another tab:
// the welcome screen's recent chats, the past-chats popup, and the character/group list.
// Rule: an entry is changed where it is, removed where it is, or (for a new character or group) added at the end.
// A list is never re-sorted and never re-rendered as a whole.
import { script, st, groupChats, powerUser, worldInfo } from './st.js';
import { log } from './state.js';

// ------------------------------------------------------------------ SillyTavern modules (optional; loaded once)

let mods = null;
let modsLoading = null;

/** Loads the SillyTavern helpers the lists need. Missing ones just disable the matching feature. */
export function loadListModules() {
    if (mods) return Promise.resolve(mods);
    if (modsLoading) return modsLoading;
    const load = async (path) => {
        try { return await import(path); } catch (error) { log.debug('optional module unavailable', path, error); return {}; }
    };
    modsLoading = Promise.all([
        load('../../../../utils.js'),
        load('../../../../templates.js'),
        load('../../../../tags.js'),
        load('../../../../welcome-screen.js'),
        load('../../../../util/AccountStorage.js'),
        load('../../../../i18n.js'),
    ]).then(([utils, templates, tags, welcome, account, i18n]) => {
        mods = { utils, templates, tags, welcome, accountStorage: account.accountStorage, t: i18n.t };
        return mods;
    });
    return modsLoading;
}

// ------------------------------------------------------------------ queue (one list change at a time, in arrival order)

let chain = Promise.resolve();

function queue(name, fn) {
    chain = chain.then(fn).catch(error => log.warn(`list update ${name} failed`, error));
    return chain;
}

// ------------------------------------------------------------------ helpers

const html = (selector, root = document) => Array.from(root.querySelectorAll(selector));

/** This tab's selected character index as a number (SillyTavern keeps it as a string or a number). */
function selectedChid() {
    const chid = st.thisChid;
    if (chid === undefined || chid === null || chid === '') return null;
    const n = Number(chid);
    return Number.isInteger(n) ? n : null;
}
const momentOf = (stamp) => mods?.utils?.timestampToMoment?.(stamp) ?? null;

function sanitizeName(name) {
    return globalThis.DOMPurify ? globalThis.DOMPurify.sanitize(String(name ?? '')) : String(name ?? '');
}

/** Replaces the contents of target with fresh, keeping the same object (other code holds references to it). */
function replaceInPlace(target, fresh, keep = []) {
    const kept = {};
    for (const key of keep) if (key in target) kept[key] = target[key];
    for (const key of Object.keys(target)) if (!(key in fresh)) delete target[key];
    Object.assign(target, fresh, kept);
}

async function fetchCharacter(avatar) {
    const res = await fetch('/api/characters/get', {
        method: 'POST',
        headers: script.getRequestHeaders(),
        body: JSON.stringify({ avatar_url: avatar }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data !== 'object' || !data.avatar) return null;
    data.name = sanitizeName(data.name);
    data.chat = String(data.chat ?? '');
    return data;
}

async function fetchGroups() {
    const res = await fetch('/api/groups/all', { method: 'POST', headers: script.getRequestHeaders({ omitContentType: true }) });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data)) return null;
    for (const group of data) {
        group.id = String(group.id);
        if (group.disabled_members === undefined) group.disabled_members = [];
        if (group.chat_id !== undefined) group.chat_id = String(group.chat_id);
        if (Array.isArray(group.chats)) group.chats = group.chats.map(String);
    }
    return data;
}

// ------------------------------------------------------------------ welcome screen: recent chats

const DEFAULT_MAX_RECENT = 15;
const DEFAULT_COLLAPSED_RECENT = 3;

function recentSettings() {
    let max = DEFAULT_MAX_RECENT;
    let collapsed = DEFAULT_COLLAPSED_RECENT;
    try {
        const raw = mods?.accountStorage?.getItem('recentChatsSettings');
        if (raw) {
            const parsed = JSON.parse(raw);
            max = Math.max(1, parseInt(parsed.maxDisplayed) || DEFAULT_MAX_RECENT);
            collapsed = Math.max(1, parseInt(parsed.collapsedDisplayed) || DEFAULT_COLLAPSED_RECENT);
        }
    } catch { /* defaults */ }
    return { max, collapsed };
}

function pinnedChats() {
    try {
        return Object.values(JSON.parse(mods?.accountStorage?.getItem('pinnedChats') || '{}'));
    } catch {
        return [];
    }
}

const recentList = () => document.querySelector('#chat .recentChatList');
const recentItems = () => html('#chat .recentChatList .recentChat');

function recentKey(el) {
    return `${el.getAttribute('data-group') || ''}|${el.getAttribute('data-avatar') || ''}|${el.getAttribute('data-file') || ''}`;
}

/** Does this recent-chats entry show the chat named by spec? */
function recentMatches(el, spec) {
    const file = el.getAttribute('data-file');
    if (spec.type === 'g') return !!el.getAttribute('data-group') && file === String(spec.id);
    return !el.getAttribute('data-group') && el.getAttribute('data-avatar') === spec.avatar && file === String(spec.file);
}

function markRecentModified() {
    const list = recentList();
    if (list) list.dataset.ltsMod = '1';
}

function recentExpanded() {
    return !!document.querySelector('#chat .recentChatList button.showMoreChats.rotated, #chat button.showMoreChats.rotated');
}

/** Collapsed list: keep the first N entries visible, so removing one pulls the next hidden one up. */
function settleRecentVisibility() {
    if (recentExpanded()) return;
    const { collapsed } = recentSettings();
    const hasToggle = !!document.querySelector('#chat button.showMoreChats');
    recentItems().forEach((el, i) => el.classList.toggle('hidden', hasToggle && i >= collapsed));
}

function setRecentPreview(el, info) {
    const message = el.querySelector('.chatMessage');
    if (message) {
        message.textContent = info.mes;
        message.title = info.mes;
    }
    const moment = momentOf(info.last_mes);
    const date = el.querySelector('.chatDate');
    if (date && moment) {
        date.textContent = moment.format('l');
        date.title = moment.format('LL LT');
    }
    const count = el.querySelector('.counterBlock small');
    if (count) count.textContent = String(info.chat_items);
    const size = el.querySelector('.fileSize');
    if (size) size.textContent = info.file_size;
}

function renameRecent(el, newFile) {
    el.setAttribute('data-file', newFile);
    const name = el.querySelector('.chatName');
    if (name) {
        name.title = `${newFile}.jsonl`;
        const spans = name.querySelectorAll(':scope > span');
        if (spans.length) spans[spans.length - 1].textContent = newFile;
    }
    // SillyTavern's own pin button looks the chat up by its old name; ours re-routes it (see onRecentClick).
    el.dataset.ltsRenamed = '1';
    markRecentModified();
}

let backfillWanted = 0;
let backfillTimer = null;

/** Removes matching entries; the gap closes, and the slot at the end is refilled from the server. */
function removeRecent(predicate) {
    const items = recentItems();
    if (!items.length) return;
    const removed = items.filter(predicate);
    if (!removed.length) return;
    for (const el of removed) el.remove();
    markRecentModified();
    settleRecentVisibility();
    const { max } = recentSettings();
    // The list only had more chats behind it if it was full.
    if (items.length >= max) {
        backfillWanted += removed.length;
        clearTimeout(backfillTimer);
        backfillTimer = setTimeout(() => queue('recent-backfill', backfillRecent), 0);
    } else if (!recentItems().length) {
        showNoRecent();
    }
}

async function showNoRecent() {
    const list = recentList();
    if (!list || list.querySelector('.noRecentChat') || !mods?.templates?.renderTemplateAsync) return;
    const markup = await mods.templates.renderTemplateAsync('welcomePanel', { chats: [], empty: true, more: false, version: '' });
    const empty = document.createRange().createContextualFragment(markup).querySelector('.noRecentChat');
    if (empty && recentList() === list && !recentItems().length) list.prepend(empty);
}

/** Fetches the recent chats and appends the ones that should now fill the freed slots at the end. */
async function backfillRecent() {
    const wanted = backfillWanted;
    backfillWanted = 0;
    const list = recentList();
    if (!wanted || !list || !mods?.templates?.renderTemplateAsync) return;
    const { max, collapsed } = recentSettings();
    const pinned = pinnedChats();
    const res = await fetch('/api/chats/recent', {
        method: 'POST',
        headers: script.getRequestHeaders(),
        body: JSON.stringify({ max, pinned }),
        cache: 'no-cache',
    });
    if (!res.ok || recentList() !== list) return;
    const data = await res.json();
    if (!Array.isArray(data)) return;
    const isPinned = (c) => pinned.some(p => p.file_name === c.file_name && (p.avatar === c.avatar || p.group === c.group));
    const stamp = (c) => momentOf(c.last_mes)?.valueOf?.() ?? 0;
    const present = new Set(recentItems().map(recentKey));
    const candidates = data
        .map(chat => ({ chat, character: st.characters.find(x => x.avatar === chat.avatar), group: st.groups.find(x => x.id === chat.group) }))
        .filter(x => x.character || x.group)
        .sort((a, b) => (isPinned(b.chat) - isPinned(a.chat)) || (stamp(b.chat) - stamp(a.chat)))
        .filter(({ chat }) => !present.has(`${chat.group || ''}|${chat.avatar || ''}|${String(chat.file_name).replace('.jsonl', '')}`))
        .slice(0, wanted);
    if (!candidates.length) {
        if (!recentItems().length) showNoRecent();
        return;
    }
    const chats = candidates.map(({ chat, character, group }) => {
        const moment = momentOf(chat.last_mes);
        return {
            ...chat,
            char_name: character?.name || group?.name || '',
            date_short: moment ? moment.format('l') : '',
            date_long: moment ? moment.format('LL LT') : '',
            chat_name: String(chat.file_name).replace('.jsonl', ''),
            char_thumbnail: character ? script.getThumbnailUrl('avatar', character.avatar) : script.system_avatar,
            is_group: !!group,
            hidden: false,
            avatar: chat.avatar || '',
            group: chat.group || '',
            pinned: isPinned(chat),
        };
    });
    const markup = await mods.templates.renderTemplateAsync('welcomePanel', { chats, empty: false, more: false, version: '' });
    if (recentList() !== list) return;
    const fresh = html('.recentChat', document.createRange().createContextualFragment(markup));
    const last = recentItems().pop();
    let anchor = last ?? null;
    for (const el of fresh) {
        if (el.classList.contains('group')) {
            const group = st.groups.find(x => x.id === el.getAttribute('data-group'));
            const avatar = el.querySelector('.avatar');
            if (group && avatar && groupChats.getGroupAvatar) avatar.replaceWith(groupChats.getGroupAvatar(group)[0] ?? avatar);
        }
        el.dataset.ltsInserted = '1';
        if (anchor) anchor.after(el);
        else list.prepend(el);
        anchor = el;
    }
    list.querySelector('.noRecentChat')?.remove();
    markRecentModified();
    settleRecentVisibility();
    void collapsed;
}

/**
 * Clicks on entries we changed: the show-more toggle, pins on renamed entries, and anything on entries we added
 * (SillyTavern attached its handlers when it drew the list, so these have none or stale ones).
 */
async function onRecentClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || !target.closest('#chat .recentChatList')) return;
    const list = recentList();
    if (!list?.dataset.ltsMod) return;

    const toggle = target.closest('button.showMoreChats');
    if (toggle) {
        event.stopImmediatePropagation();
        event.preventDefault();
        const expand = !toggle.classList.contains('rotated');
        toggle.classList.toggle('rotated', expand);
        if (mods?.t) toggle.title = expand ? mods.t`Show less recent chats` : mods.t`Show more recent chats`;
        if (expand) recentItems().forEach(el => el.classList.remove('hidden'));
        else settleRecentVisibility();
        return;
    }

    const item = target.closest('.recentChat');
    if (!item) return;
    const button = target.closest('.pinChat, .renameChat, .deleteChat');
    const inserted = !!item.dataset.ltsInserted;
    const stalePin = !!item.dataset.ltsRenamed && button?.classList.contains('pinChat');
    if (!inserted && !stalePin) return;
    event.stopImmediatePropagation();
    event.preventDefault();

    const avatar = item.getAttribute('data-avatar');
    const groupId = item.getAttribute('data-group');
    const file = item.getAttribute('data-file');
    if (!button) {
        await openRecent(avatar, groupId, file);
        return;
    }
    // Rename, delete and pin redraw the list in SillyTavern anyway: redraw it now and click the same button there.
    const action = ['pinChat', 'renameChat', 'deleteChat'].find(c => button.classList.contains(c));
    const expand = recentExpanded();
    await mods?.welcome?.openWelcomeScreen?.({ force: true, expand });
    const fresh = recentItems().find(el => recentKey(el) === `${groupId || ''}|${avatar || ''}|${file || ''}`);
    fresh?.querySelector(`.${action}`)?.click();
}

async function openRecent(avatar, groupId, file) {
    try {
        if (groupId) {
            await groupChats.openGroupById(groupId);
            script.setActiveGroup?.(groupId);
            script.saveSettingsDebounced();
            if (script.getCurrentChatId() !== file) await groupChats.openGroupChat(groupId, file);
        } else if (avatar) {
            const id = st.characters.findIndex(x => x.avatar === avatar);
            if (id < 0) return;
            await script.selectCharacterById(id);
            script.setActiveCharacter?.(avatar);
            script.saveSettingsDebounced();
            if (script.getCurrentChatId() !== file) await script.openCharacterChat(file);
        }
    } catch (error) {
        log.warn('opening a recent chat failed', error);
    }
}

// ------------------------------------------------------------------ past-chats popup (this tab's character or group)

function pastChatsBelongTo(spec) {
    if (spec.type === 'g') {
        const group = st.selectedGroup ? st.groups.find(g => g.id === st.selectedGroup) : null;
        return !!group && (group.chats ?? []).map(String).includes(String(spec.id));
    }
    if (st.selectedGroup) return false;
    const chid = selectedChid();
    return chid !== null && st.characters[chid]?.avatar === spec.avatar;
}

function pastChatFile(spec) {
    return String(spec.type === 'g' ? spec.id : spec.file);
}

function pastChatBlocks(spec) {
    if (!pastChatsBelongTo(spec)) return [];
    const file = pastChatFile(spec);
    return html('#select_chat_div .select_chat_block_wrapper').filter(w => w.querySelector('.select_chat_block')?.getAttribute('file_name') === file);
}

function setPastChatPreview(wrapper, info) {
    const mes = String(info.mes ?? '');
    const preview = mes.length > 400 ? `...${mes.substring(mes.length - 400)}` : mes;
    const set = (selector, text) => { const el = wrapper.querySelector(selector); if (el) el.textContent = text; };
    set('.select_chat_block_mes', preview);
    set('.chat_file_size', `(${info.file_size},`);
    set('.chat_messages_num', `${info.chat_items} 💬)`);
    const moment = momentOf(info.last_mes);
    if (moment) set('.chat_messages_date', moment.format('lll'));
}

// ------------------------------------------------------------------ chats: activity, rename, delete

/** A chat was saved (or changed on disk): update its preview wherever it is listed. */
export function chatActivity(spec, info, deleted) {
    if (!spec) return;
    queue('chat-activity', async () => {
        await loadListModules();
        if (deleted) return removeChatEverywhere(spec);
        if (!info) return;
        for (const el of recentItems()) if (recentMatches(el, spec)) setRecentPreview(el, info);
        for (const wrapper of pastChatBlocks(spec)) setPastChatPreview(wrapper, info);
    });
}

/**
 * A pinned chat that was renamed elsewhere stays pinned here under its new name. SillyTavern keeps pins per tab and
 * moves them when a chat is renamed in that tab; this runs SillyTavern's own pin handler for the rename.
 */
function movePin(spec, newSpec) {
    let data;
    if (spec.type === 'g') {
        const group = st.groups.find(g => (g.chats ?? []).map(String).includes(String(spec.id)));
        if (!group) return;
        data = { avatarId: undefined, groupId: group.id, oldFileName: `${spec.id}.jsonl`, newFileName: `${newSpec.id}.jsonl` };
    } else {
        data = { avatarId: spec.avatar, groupId: undefined, oldFileName: `${spec.file}.jsonl`, newFileName: `${newSpec.file}.jsonl` };
    }
    try {
        const listeners = script.eventSource?.events?.[script.event_types?.CHAT_RENAMED];
        const pinHandler = Array.isArray(listeners) ? listeners.find(fn => String(fn).includes('PinnedChatsManager')) : null;
        if (pinHandler) {
            pinHandler(data);
            return;
        }
        // Older/newer SillyTavern without that handler: move it in storage (shows after the next reload).
        const raw = mods?.accountStorage?.getItem?.('pinnedChats');
        if (!raw) return;
        const pins = JSON.parse(raw);
        const keyOf = (c) => `${c.group ? 'group_' + c.group : ''}${c.avatar ? 'char_' + c.avatar : ''}_${c.file_name}`;
        const oldKey = keyOf({ group: data.groupId, avatar: data.avatarId, file_name: data.oldFileName });
        if (!pins[oldKey]) return;
        const moved = { group: data.groupId, avatar: data.avatarId, file_name: data.newFileName };
        delete pins[oldKey];
        pins[keyOf(moved)] = moved;
        mods.accountStorage.setItem('pinnedChats', JSON.stringify(pins));
    } catch (error) {
        log.debug('moving the pin failed', error);
    }
}

export function chatRenamed(spec, newSpec) {
    if (!spec || !newSpec) return;
    queue('chat-renamed', async () => {
        await loadListModules();
        movePin(spec, newSpec);
        const newFile = pastChatFile(newSpec);
        for (const el of recentItems()) if (recentMatches(el, spec)) renameRecent(el, newFile);
        for (const wrapper of pastChatBlocks(spec)) {
            wrapper.querySelector('.select_chat_block')?.setAttribute('file_name', newFile);
            wrapper.querySelector('.PastChat_cross')?.setAttribute('file_name', newFile);
            const name = wrapper.querySelector('.select_chat_block_filename');
            if (name) name.textContent = newFile;
        }
        // Keep "which chat opens next" pointing at the renamed file.
        if (spec.type === 'c') {
            const character = st.characters.find(c => c.avatar === spec.avatar);
            if (character && character.chat === spec.file) character.chat = newFile;
        } else {
            for (const group of st.groups) {
                if (!Array.isArray(group.chats)) continue;
                const i = group.chats.map(String).indexOf(String(spec.id));
                if (i < 0) continue;
                group.chats[i] = newFile;
                if (String(group.chat_id) === String(spec.id)) group.chat_id = newFile;
            }
        }
    });
}

export function chatDeleted(spec) {
    if (!spec) return;
    queue('chat-deleted', async () => {
        await loadListModules();
        removeChatEverywhere(spec);
        if (spec.type === 'g') {
            for (const group of st.groups) {
                if (!Array.isArray(group.chats)) continue;
                const i = group.chats.map(String).indexOf(String(spec.id));
                if (i >= 0 && !(group.id === st.selectedGroup && String(group.chat_id) === String(spec.id))) group.chats.splice(i, 1);
            }
        }
    });
}

function removeChatEverywhere(spec) {
    removeRecent(el => recentMatches(el, spec));
    for (const wrapper of pastChatBlocks(spec)) wrapper.remove();
}

// ------------------------------------------------------------------ paged character lists
// SillyTavern draws three paged lists of characters: the main character/group list and, in the group editor,
// the group's members and the characters that can be added. Each is captured when SillyTavern draws it,
// so entries can be changed, removed (the next one moves up) and added (at the end) without a redraw.

const jq = (x) => globalThis.jQuery(x);

const MAIN = '#rm_print_characters_block';

function memberBlockByAvatar(listSelector, avatar) {
    return html(`${listSelector} > .group_member`).find(el => jq(el).data('id') === avatar) ?? null;
}

/** @type {Record<string, {pager: string, list: string, blocks: () => Element[], charBlock: (id: number, avatar: string) => Element|null, build: (entity: any) => Element|null, fill: Function, filter: () => any}>} */
const PAGED = {
    main: {
        pager: '#rm_print_characters_pagination',
        list: MAIN,
        blocks: () => html(`${MAIN} > .character_select, ${MAIN} > .group_select, ${MAIN} > .bogus_folder_select`),
        charBlock: (id) => document.querySelector(`${MAIN} .character_select[data-chid="${id}"]`),
        build: (entity) => {
            if (entity.type === 'character') return newCharacterBlock(entity.item, entity.id)[0];
            if (entity.type === 'group' && groupChats.getGroupBlock) return groupChats.getGroupBlock(entity.item)[0];
            return null; // tag folders are drawn by SillyTavern only
        },
        fill: (el, item, id, bust) => fillCharacterBlock(jq(el), item, id, bust),
        filter: () => script.entitiesFilter,
    },
    members: {
        pager: '#rm_group_members_pagination',
        list: '#rm_group_members',
        blocks: () => html('#rm_group_members > .group_member'),
        charBlock: (id, avatar) => memberBlockByAvatar('#rm_group_members', avatar),
        build: (entity) => entity.type === 'character' ? newMemberBlock(entity.item, entity.id)[0] : null,
        fill: (el, item, id, bust) => fillMemberBlock(jq(el), item, id, bust),
        filter: () => groupChats.groupMembersFilter,
    },
    candidates: {
        pager: '#rm_group_add_members_pagination',
        list: '#rm_group_add_members',
        blocks: () => html('#rm_group_add_members > .group_member'),
        charBlock: (id, avatar) => memberBlockByAvatar('#rm_group_add_members', avatar),
        build: (entity) => entity.type === 'character' ? newMemberBlock(entity.item, entity.id)[0] : null,
        fill: (el, item, id, bust) => fillMemberBlock(jq(el), item, id, bust),
        filter: () => groupChats.groupCandidatesFilter,
    },
};

/** The entity arrays each list pages through, captured when SillyTavern last drew it. */
const sources = {};

/** Captures the lists SillyTavern pages through, so in-place changes also hold when the page is turned. */
export function installListCapture() {
    const fn = globalThis.jQuery?.fn;
    const original = fn?.pagination;
    if (typeof original !== 'function' || original.ltsWrapped) return;
    const wrapped = function (options, ...rest) {
        try {
            if (options && typeof options === 'object' && Array.isArray(options.dataSource)) {
                for (const [key, d] of Object.entries(PAGED)) {
                    if (this.is?.(d.pager)) sources[key] = options.dataSource;
                }
            }
        } catch { /* never get in SillyTavern's way */ }
        return original.call(this, options, ...rest);
    };
    Object.assign(wrapped, original);
    wrapped.ltsWrapped = true;
    fn.pagination = wrapped;
}

export const listCaptured = () => Array.isArray(sources.main);

function pagerModel(key) {
    return jq(PAGED[key].pager)?.data?.('pagination')?.model ?? null;
}

function thumbnail(avatar, bust = false) {
    return avatar && avatar !== 'none' ? script.getThumbnailUrl('avatar', avatar, bust) : script.default_avatar;
}

function printTags($el, id) {
    try {
        mods?.tags?.printTagList?.($el.find('.tags'), { forEntityOrKey: id, tagOptions: { isCharacterList: true } });
    } catch (error) {
        log.debug('tag list refresh failed', error);
    }
}

const isFav = (item) => item.fav === true || item.fav == 'true';

/** Mirrors SillyTavern's getCharacterBlock for one entry, editing it in place. */
function fillCharacterBlock($el, item, id, bust = false) {
    $el.attr({ 'data-chid': id, id: `CharID${id}` });
    const img = $el.find('img');
    const src = thumbnail(item.avatar, bust);
    if (img.attr('src') !== src) img.attr('src', src);
    img.attr('alt', item.name);
    $el.find('.avatar').attr('title', `[Character] ${item.name}\nFile: ${item.avatar}`);
    $el.find('.ch_name').text(item.name).attr('title', `[Character] ${item.name}`);
    if (powerUser.power_user?.show_card_avatar_urls) $el.find('.ch_avatar_url').text(item.avatar);
    $el.toggleClass('is_fav', isFav(item));
    $el.find('.ch_fav').val(item.fav);
    const description = item.data?.creator_notes || '';
    $el.find('.ch_description').text(description).toggle(!!description);
    const auxField = powerUser.power_user?.aux_field || 'character_version';
    const aux = (item.data && item.data[auxField]) || '';
    $el.find('.character_version').text(aux).toggle(!!aux);
    printTags($el, id);
}

function newCharacterBlock(item, id) {
    const $el = jq('#character_template .character_select').clone();
    $el.find('.ch_fav_icon').css('display', 'none');
    const assistant = mods?.welcome?.getPermanentAssistantAvatar?.();
    if (item.avatar !== assistant) $el.find('.ch_assistant').remove();
    fillCharacterBlock($el, item, id);
    return $el;
}

/** Mirrors SillyTavern's getGroupCharacterBlock (group editor lists) for one entry, editing it in place. */
function fillMemberBlock($el, item, id, bust = false) {
    $el.data('id', item.avatar);
    $el.attr('data-chid', id);
    const src = thumbnail(item.avatar, bust);
    const img = $el.find('.avatar img');
    if (img.attr('src') !== src) img.attr('src', src);
    img.attr('title', item.avatar);
    $el.find('.ch_name').text(item.name);
    $el.find('.ch_fav').val(String(isFav(item)));
    $el.toggleClass('is_fav', isFav(item));
    const auxField = powerUser.power_user?.aux_field || 'character_version';
    const aux = (item.data && item.data[auxField]) || '';
    $el.find('.character_version').text(aux).toggle(!!aux);
    printTags($el, id);
}

function newMemberBlock(item, id) {
    const $el = jq('#group_member_template .group_member').clone();
    fillMemberBlock($el, item, id);
    const group = openGroup();
    $el.toggleClass('disabled', !!group?.disabled_members?.includes(item.avatar));
    return $el;
}

function openGroup() {
    const id = groupChats.openGroupId;
    return id ? st.groups.find(g => g.id === id) ?? null : null;
}

function isShown(key, entity) {
    const d = PAGED[key];
    if (entity.type === 'character') return !!d.charBlock(entity.id, entity.item?.avatar);
    if (entity.type === 'group') return !!groupBlock(entity.item?.id);
    return true;
}

const groupBlock = (id) => html(`${MAIN} .group_select`).find(el => el.getAttribute('data-grid') === String(id)) ?? null;

function forEachEntity(list, fn) {
    for (const entity of list) {
        fn(entity);
        if (Array.isArray(entity.entities)) forEachEntity(entity.entities, fn);
    }
}

function removeEntity(list, match) {
    let removed = false;
    for (let i = list.length - 1; i >= 0; i--) {
        if (match(list[i])) {
            list.splice(i, 1);
            removed = true;
        } else if (Array.isArray(list[i].entities)) {
            removed = removeEntity(list[i].entities, match) || removed;
        }
    }
    return removed;
}

function insertAtEnd(key, el) {
    const d = PAGED[key];
    // An empty list shows a "no items" placeholder: it goes once something is in the list.
    document.querySelector(d.list)?.querySelector(':scope > .empty_block')?.remove();
    const last = d.blocks().pop();
    if (last) last.after(el);
    else document.querySelector(d.list)?.prepend(el);
}

/** Counter ("1-50 .. 120") and the next-page button, after the list grew or shrank. */
function updatePager(key) {
    const model = pagerModel(key);
    const list = sources[key];
    if (!model || !list) return;
    model.totalNumber = list.length;
    const total = list.length;
    const pageSize = Number(model.pageSize) || 1;
    const page = Number(model.pageNumber) || 1;
    const totalPage = Math.max(Math.ceil(total / pageSize), 1);
    const root = document.querySelector(PAGED[key].pager);
    if (!root) return;
    const nav = root.querySelector('.paginationjs-nav');
    if (nav) nav.textContent = `${(page - 1) * pageSize + 1}-${Math.min(page * pageSize, total)} .. ${total}`;
    const next = root.querySelector('.paginationjs-next');
    if (next) {
        const enable = page < totalPage;
        if (enable && next.classList.contains('disabled')) {
            next.className = 'paginationjs-next J-paginationjs-next';
            next.setAttribute('data-num', String(page + 1));
            next.setAttribute('title', 'Next page');
        } else if (!enable && !next.classList.contains('disabled')) {
            next.className = 'paginationjs-next disabled';
            next.removeAttribute('data-num');
            next.removeAttribute('title');
        }
    }
    // The page being shown has nothing left on it (its last entry was removed): show the page before it.
    if (page > totalPage && page > 1 && !PAGED[key].blocks().length) {
        try { jq(PAGED[key].pager).pagination('go', totalPage); } catch { /* ignore */ }
    }
}

/** After an entry left the visible page, pull the next entry from the following page into the last slot. */
function backfillPage(key) {
    const model = pagerModel(key);
    const list = sources[key];
    if (!list || !model) return;
    const pageSize = Number(model.pageSize) || 0;
    const page = Number(model.pageNumber) || 1;
    if (!pageSize) return;
    const end = Math.min(page * pageSize, list.length);
    let shown = PAGED[key].blocks().length;
    for (let i = (page - 1) * pageSize; i < end && shown < pageSize; i++) {
        const entity = list[i];
        if (!entity || isShown(key, entity)) continue;
        const el = PAGED[key].build(entity);
        if (!el) continue;
        insertAtEnd(key, el);
        shown++;
    }
}

/** Does this entity pass the filter (search text, tags) the list is currently showing? */
function passesFilter(key, entity) {
    try {
        const filter = PAGED[key].filter();
        if (!filter?.hasAnyFilter?.()) return true;
        return filter.applyFilters([entity]).length > 0;
    } catch (error) {
        log.debug('filter check failed', error);
        return false;
    }
}

/** A new entry goes at the end of the list (if it passes the list's filter); drawn only if the end is on screen. */
function appendEntity(key, entity) {
    const list = sources[key];
    if (!list || !passesFilter(key, entity)) return;
    list.push(entity);
    updatePager(key);
    const model = pagerModel(key);
    const pageSize = Number(model?.pageSize) || 0;
    const page = Number(model?.pageNumber) || 1;
    const index = list.length - 1;
    if (pageSize && index >= (page - 1) * pageSize && index < page * pageSize) {
        const el = PAGED[key].build(entity);
        if (el) insertAtEnd(key, el);
    }
}

/** Removes the entries matching `match` from a list (data and screen), then closes the gap. */
function removeFromList(key, match, blockOf) {
    const list = sources[key];
    if (list) removeEntity(list, match);
    blockOf()?.remove();
    updatePager(key);
    backfillPage(key);
}

function refreshGroupBlocksWith(avatar) {
    for (const group of st.groups) {
        if (!Array.isArray(group.members) || !group.members.includes(avatar)) continue;
        const el = groupBlock(group.id);
        if (el && groupChats.getGroupBlock) el.replaceWith(groupChats.getGroupBlock(group)[0]);
    }
}

function refreshRecentForCharacter(avatar, character, newAvatar = avatar) {
    for (const el of recentItems()) {
        if (el.getAttribute('data-group') || el.getAttribute('data-avatar') !== avatar) continue;
        if (newAvatar !== avatar) el.setAttribute('data-avatar', newAvatar);
        const img = el.querySelector('.avatar img');
        if (img) {
            const src = script.getThumbnailUrl('avatar', newAvatar);
            if (img.getAttribute('src') !== src) img.setAttribute('src', src);
            img.alt = character.name;
        }
        const box = el.querySelector('.avatar');
        if (box) box.title = `[Character] ${character.name}\nFile: ${newAvatar}`;
        const name = el.querySelector('.characterName');
        if (name) name.textContent = character.name;
        markRecentModified();
    }
}

// ------------------------------------------------------------------ World Info "Filter to Characters" dropdowns

const fileNameOf = (avatar) => String(avatar ?? '').replace(/\.[^/.]+$/, '');

/** Each open World Info entry has a character picker listing characters by file name: keep them current. */
function updateWiCharacterOptions({ rename, remove, add }) {
    for (const select of html('select[name="characterFilter"]')) {
        let changed = false;
        const options = Array.from(select.options).filter(o => o.getAttribute('data-type') === 'character');
        if (rename) {
            for (const o of options) {
                if (o.textContent === rename[0]) { o.textContent = rename[1]; changed = true; }
            }
        }
        if (remove) {
            for (const o of options) {
                if (o.textContent === remove) { o.remove(); changed = true; }
            }
        }
        if (add && !options.some(o => o.textContent === add)) {
            const option = document.createElement('option');
            option.textContent = add;
            option.setAttribute('data-type', 'character');
            const firstTag = Array.from(select.options).find(o => o.getAttribute('data-type') === 'tag');
            select.insertBefore(option, firstTag ?? null);
            changed = true;
        }
        if (changed) {
            try { jq(select).trigger('change.select2'); } catch { /* not a select2 */ }
        }
    }
}

// ------------------------------------------------------------------ data keyed by a character's file name

/**
 * When a character is renamed, its file name changes, and SillyTavern moves everything it keeps under the old
 * name (tags, extra lorebooks, the "assistant" choice, attachments, gallery folder). The renaming tab does that;
 * other tabs do it here in memory, so a later save from them doesn't put the old names back.
 */
function moveCharacterKeys(oldAvatar, newAvatar) {
    try {
        const tagMap = mods?.tags?.tag_map;
        if (tagMap && Object.hasOwn(tagMap, oldAvatar)) {
            tagMap[newAvatar] = tagMap[oldAvatar] || [];
            delete tagMap[oldAvatar];
        }
        const oldName = fileNameOf(oldAvatar);
        const newName = fileNameOf(newAvatar);
        const charLore = worldInfo.world_info?.charLore?.find?.(x => x.name == oldName);
        if (charLore) charLore.name = newName;
        const charNote = st.extensionSettings?.note?.chara?.find?.(x => x.name == oldName);
        if (charNote) charNote.name = newName;
        for (const bag of [st.extensionSettings?.character_attachments, st.extensionSettings?.gallery?.folders]) {
            if (bag && Object.hasOwn(bag, oldAvatar)) {
                bag[newAvatar] = bag[oldAvatar];
                delete bag[oldAvatar];
            }
        }
        if (mods?.accountStorage?.getItem?.('assistant') === oldAvatar) mods.accountStorage.setItem('assistant', newAvatar);
    } catch (error) {
        log.debug('moving character data failed', error);
    }
}

// ------------------------------------------------------------------ characters

/** Fallback when the main list could not be captured: redraw it the old way rather than leave it wrong. */
function fallbackRedraw() {
    log.debug('character list not captured; redrawing it');
    script.printCharactersDebounced();
}

function refreshCharacterEverywhere(id, target, avatar, bust = false) {
    for (const key of Object.keys(PAGED)) {
        const el = PAGED[key].charBlock(id, avatar);
        if (el) PAGED[key].fill(el, target, id, bust);
    }
}

export function characterChanged(avatar, { avatarChanged = false } = {}) {
    if (!avatar) return;
    queue('character-changed', async () => {
        await loadListModules();
        const id = st.characters.findIndex(c => c.avatar === avatar);
        if (id < 0) return addCharacter(avatar);
        const fresh = await fetchCharacter(avatar);
        if (!fresh) return;
        const target = st.characters[id];
        if (!target || target.avatar !== avatar) return;
        replaceInPlace(target, fresh, id === selectedChid() ? ['chat'] : []);
        refreshCharacterEverywhere(id, target, avatar, avatarChanged);
        refreshRecentForCharacter(avatar, target);
        refreshGroupBlocksWith(avatar);
        if (id === selectedChid() && st.menuType === 'character_edit') {
            try { script.select_selected_character(id, { switchMenu: false }); } catch { /* ignore */ }
        }
    });
}

export function characterAdded(avatar) {
    queue('character-added', async () => {
        await loadListModules();
        if (avatar) return addCharacter(avatar);
        // No name given: find the new ones by comparing with the server's list.
        const res = await fetch('/api/characters/all', { method: 'POST', headers: script.getRequestHeaders(), body: '{}' });
        if (!res.ok) return;
        const all = await res.json();
        for (const c of Array.isArray(all) ? all : []) {
            if (c?.avatar && !st.characters.some(x => x.avatar === c.avatar)) await addCharacter(c.avatar);
        }
    });
}

async function addCharacter(avatar) {
    if (st.characters.some(c => c.avatar === avatar)) return;
    const fresh = await fetchCharacter(avatar);
    if (!fresh || st.characters.some(c => c.avatar === avatar)) return;
    st.characters.push(fresh);
    const id = st.characters.length - 1;
    const entity = () => ({ item: fresh, id, type: 'character' });
    if (!listCaptured()) fallbackRedraw();
    else appendEntity('main', script.characterToEntity(fresh, id));
    // The group editor's "add members" list, if a group is open (a new character is never a member yet).
    if (openGroup() && sources.candidates) appendEntity('candidates', entity());
    updateWiCharacterOptions({ add: fileNameOf(avatar) });
}

export function characterRenamed(oldAvatar, newAvatar) {
    if (!oldAvatar || !newAvatar) return;
    queue('character-renamed', async () => {
        await loadListModules();
        const id = st.characters.findIndex(c => c.avatar === oldAvatar);
        if (id < 0) return addCharacter(newAvatar);
        const fresh = await fetchCharacter(newAvatar);
        if (!fresh) return;
        const target = st.characters[id];
        moveCharacterKeys(oldAvatar, newAvatar);
        replaceInPlace(target, fresh, id === selectedChid() ? ['chat'] : []);
        refreshCharacterEverywhere(id, target, oldAvatar);
        refreshRecentForCharacter(oldAvatar, target, newAvatar);
        for (const group of st.groups) {
            for (const field of ['members', 'disabled_members']) {
                if (!Array.isArray(group[field])) continue;
                const i = group[field].indexOf(oldAvatar);
                if (i >= 0) group[field][i] = newAvatar;
            }
        }
        refreshGroupBlocksWith(newAvatar);
        updateWiCharacterOptions({ rename: [fileNameOf(oldAvatar), fileNameOf(newAvatar)] });
    });
}

export function characterDeleted(avatar) {
    if (!avatar) return;
    queue('character-deleted', async () => {
        await loadListModules();
        const id = st.characters.findIndex(c => c.avatar === avatar);
        if (id < 0) return;
        st.characters.splice(id, 1);
        const n = selectedChid();
        if (n === id) script.setCharacterId(undefined);
        else if (n !== null && n > id) script.setCharacterId(n - 1);
        removeRecent(el => !el.getAttribute('data-group') && el.getAttribute('data-avatar') === avatar);
        updateWiCharacterOptions({ remove: fileNameOf(avatar) });
        if (!listCaptured()) fallbackRedraw();
        for (const key of Object.keys(PAGED)) {
            if (key === 'main' && !listCaptured()) continue;
            const block = PAGED[key].charBlock(id, avatar);
            const list = sources[key];
            if (list) {
                removeEntity(list, e => e.type === 'character' && Number(e.id) === id);
                forEachEntity(list, (e) => { if (e.type === 'character' && Number(e.id) > id) e.id = Number(e.id) - 1; });
            }
            block?.remove();
            // Entries after it moved down one place in SillyTavern's character array.
            for (const el of PAGED[key].blocks()) {
                const chid = Number(el.getAttribute('data-chid'));
                if (el.hasAttribute('data-chid') && chid > id) {
                    el.setAttribute('data-chid', String(chid - 1));
                    if (key === 'main') el.id = `CharID${chid - 1}`;
                }
            }
            updatePager(key);
            backfillPage(key);
        }
        refreshGroupBlocksWith(avatar);
    });
}

/** A character file changed on disk without a tab saying what happened. */
export function characterExternal(file) {
    const avatar = String(file || '');
    if (!avatar) return;
    queue('character-external', async () => {
        await loadListModules();
        const known = st.characters.some(c => c.avatar === avatar);
        const fresh = await fetchCharacter(avatar);
        if (!fresh) {
            if (known) characterDeleted(avatar);
            return;
        }
        if (known) characterChanged(avatar, { avatarChanged: true });
        else characterAdded(avatar);
    });
}

// ------------------------------------------------------------------ groups

function refreshRecentForGroup(group) {
    for (const el of recentItems()) {
        if (el.getAttribute('data-group') !== group.id) continue;
        const name = el.querySelector('.characterName');
        if (name) name.textContent = group.name;
        const avatar = el.querySelector('.avatar');
        if (avatar && groupChats.getGroupAvatar) {
            const fresh = groupChats.getGroupAvatar(group)[0];
            if (fresh) avatar.replaceWith(fresh);
        }
        markRecentModified();
    }
}

/**
 * The group open in this tab's group editor changed elsewhere: move characters between its "members" and
 * "add members" lists (removed from one, added at the end of the other) and update "disabled" marks.
 */
function syncOpenGroupEditor(group, before) {
    if (!openGroup() || openGroup() !== group) return;
    const was = new Set(before.members ?? []);
    const now = new Set(group.members ?? []);
    const entityFor = (avatar) => {
        const id = st.characters.findIndex(c => c.avatar === avatar);
        return id < 0 ? null : { item: st.characters[id], id, type: 'character' };
    };
    for (const avatar of was) {
        if (now.has(avatar)) continue;
        removeFromList('members', e => e.item?.avatar === avatar, () => PAGED.members.charBlock(-1, avatar));
        const entity = entityFor(avatar);
        if (entity) appendEntity('candidates', entity);
    }
    for (const avatar of now) {
        if (was.has(avatar)) continue;
        removeFromList('candidates', e => e.item?.avatar === avatar, () => PAGED.candidates.charBlock(-1, avatar));
        const entity = entityFor(avatar);
        if (entity) appendEntity('members', entity);
    }
    const disabled = new Set(group.disabled_members ?? []);
    for (const el of PAGED.members.blocks()) el.classList.toggle('disabled', disabled.has(jq(el).data('id')));
}

/** Groups: anything changed, added or deleted. Compares with the server and updates each entry in place. */
export function groupsChanged(hint = {}) {
    queue('groups', async () => {
        await loadListModules();
        const fresh = await fetchGroups();
        if (!fresh) return;
        const byId = new Map(fresh.map(g => [g.id, g]));
        // Deleted
        for (const group of [...st.groups]) {
            if (byId.has(group.id)) continue;
            const i = st.groups.indexOf(group);
            if (i >= 0) st.groups.splice(i, 1);
            removeRecent(el => el.getAttribute('data-group') === group.id);
            if (listCaptured()) removeFromList('main', e => e.type === 'group' && e.item?.id === group.id, () => groupBlock(group.id));
            else groupBlock(group.id)?.remove();
        }
        // Changed
        for (const group of st.groups) {
            const next = byId.get(group.id);
            if (!next) continue;
            const selected = group.id === st.selectedGroup;
            const before = JSON.parse(JSON.stringify(group));
            replaceInPlace(group, next, selected ? ['chat_id'] : []);
            if (!selected && hint.keepChat?.[group.id]) group.chat_id = hint.keepChat[group.id];
            if (JSON.stringify(group) === JSON.stringify(before)) continue;
            const el = groupBlock(group.id);
            if (el && groupChats.getGroupBlock) el.replaceWith(groupChats.getGroupBlock(group)[0]);
            refreshRecentForGroup(group);
            syncOpenGroupEditor(group, before);
        }
        // Added
        const known = new Set(st.groups.map(g => g.id));
        for (const next of fresh) {
            if (known.has(next.id)) continue;
            st.groups.push(next);
            if (!listCaptured()) { fallbackRedraw(); continue; }
            appendEntity('main', script.groupToEntity(next));
        }
    });
}

export function installLists() {
    installListCapture();
    loadListModules();
    document.addEventListener('click', onRecentClick, true);
}

// Capture the list as early as possible: SillyTavern draws it before extensions finish starting.
installListCapture();
