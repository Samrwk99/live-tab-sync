// Incremental chat saves (1.5.0).
//
// The tab keeps a copy of the server's chat: the exact text of every line (header first). When SillyTavern
// saves, the save request is compared with that copy using native string comparison from both ends; only the
// part in between is actually read. The plugin then gets a short edit list (keep N / drop N / add lines)
// instead of the whole chat, rebuilds the chat from its own copy and forwards it to SillyTavern's save route
// as usual. Every kept run and the whole result carry a 64-bit fingerprint; on any mismatch the plugin refuses
// and the tab sends the full save straight away, so the file always matches what a full save would write.
import { state, settings, specKey, log } from './state.js';
import { hashLineInto, runFingerprint } from './line-hash.js';

const MIB = 1024 * 1024;
const MAX_COPIES = 3;
/** An edit list adding more than this share of the chat is sent as a full save instead. */
const MAX_DELTA_SHARE = 0.5;
const SLICE_MS = 8;

const QUOTE = 34, BACKSLASH = 92, LBRACKET = 91, RBRACKET = 93, LBRACE = 123, RBRACE = 125, COMMA = 44, COLON = 58;

/** Counts for troubleshooting and tests: saves sent incrementally, in full, and incremental ones refused. */
export const stats = { incremental: 0, full: 0, refused: 0, lastReason: '' };

/** room key -> { lines: string[], ha: number[], hb: number[] } */
const copies = new Map();
/** room key -> token of the scan building its copy */
const scans = new Map();

// ------------------------------------------------------------------ settings

/** The threshold in MB, with anything equal to zero (0, 0.000, -0) as 0. */
export function thresholdMB() {
    const value = Number(settings().incSaveThresholdMB);
    if (!Number.isFinite(value) || value === 0) return 0;
    return value;
}

/** A negative threshold turns incremental saves off: no copies are kept. */
function copiesWanted() {
    return state.active && thresholdMB() >= 0;
}

export function pluginSupportsIncremental() {
    return Array.isArray(state.features) && state.features.includes('inc-save');
}

// ------------------------------------------------------------------ JSON scanning (no parsing)

/**
 * A copy of a piece of a request body that doesn't keep the whole body alive. Browsers may keep a slice as a
 * view into the original string; a new message kept for many saves would otherwise hold on to every
 * (possibly huge) request it came from.
 */
function detach(text) {
    return (' ' + text).slice(1);
}

function isWs(c) {
    return c === 32 || c === 10 || c === 13 || c === 9;
}

function skipWs(s, i) {
    while (i < s.length && isWs(s.charCodeAt(i))) i++;
    return i;
}

/** s[i] is an opening quote. Returns the index after the closing quote, or -1. */
function skipString(s, i) {
    let from = i + 1;
    for (;;) {
        const q = s.indexOf('"', from);
        if (q < 0) return -1;
        let k = q - 1;
        while (s.charCodeAt(k) === BACKSLASH) k--;
        if ((q - 1 - k) % 2 === 0) return q + 1;
        from = q + 1;
    }
}

/** s[j] is a closing quote. Returns the index of its opening quote, or -1. */
function openingQuote(s, j) {
    let from = j - 1;
    while (from >= 0) {
        const q = s.lastIndexOf('"', from);
        if (q < 0) return -1;
        let k = q - 1;
        while (k >= 0 && s.charCodeAt(k) === BACKSLASH) k--;
        if ((q - 1 - k) % 2 === 0) return q;
        from = q - 1;
    }
    return -1;
}

/** Index just after the JSON value starting at i, or -1. */
function skipValue(s, i) {
    const c = s.charCodeAt(i);
    if (c === QUOTE) return skipString(s, i);
    if (c === LBRACE || c === LBRACKET) {
        let depth = 0;
        let j = i;
        while (j < s.length) {
            const d = s.charCodeAt(j);
            if (d === QUOTE) {
                j = skipString(s, j);
                if (j < 0) return -1;
                continue;
            }
            if (d === LBRACE || d === LBRACKET) depth++;
            else if (d === RBRACE || d === RBRACKET) {
                depth--;
                if (depth === 0) return j + 1;
            }
            j++;
        }
        return -1;
    }
    let j = i;
    while (j < s.length) {
        const d = s.charCodeAt(j);
        if (d === COMMA || d === RBRACKET || d === RBRACE || isWs(d)) break;
        j++;
    }
    return j > i ? j : -1;
}

/**
 * Finds the chat array in a save request body without reading the chat itself.
 * Returns { start, end, meta }: start is just after "[", end is the index of the closing "]", and meta is
 * the rest of the body (everything but the chat). Null if the body doesn't look like a chat save.
 */
export function locateChat(s) {
    if (typeof s !== 'string') return null;
    let i = skipWs(s, 0);
    if (s.charCodeAt(i) !== LBRACE) return null;
    i++;
    let start = -1;
    for (let n = 0; n < 64 && start < 0; n++) {
        i = skipWs(s, i);
        if (s.charCodeAt(i) !== QUOTE) return null;
        const keyEnd = skipString(s, i);
        if (keyEnd < 0) return null;
        let key;
        try { key = JSON.parse(s.slice(i, keyEnd)); } catch { return null; }
        i = skipWs(s, keyEnd);
        if (s.charCodeAt(i) !== COLON) return null;
        i = skipWs(s, i + 1);
        if (key === 'chat') {
            if (s.charCodeAt(i) !== LBRACKET) return null;
            start = i + 1;
            break;
        }
        const valueEnd = skipValue(s, i);
        if (valueEnd < 0) return null;
        i = skipWs(s, valueEnd);
        if (s.charCodeAt(i) !== COMMA) return null;
        i++;
    }
    if (start < 0) return null;

    // The end of the chat array, found from the end of the body. Only plain values (strings, numbers,
    // true/false/null) may follow it; anything else is left to a full save. The elements in between are
    // checked later, so a wrong guess here can't produce a wrong save.
    let j = s.length - 1;
    while (j >= 0 && isWs(s.charCodeAt(j))) j--;
    if (s.charCodeAt(j) !== RBRACE) return null;
    j--;
    let end = -1;
    for (let n = 0; n < 64 && end < 0; n++) {
        while (j >= 0 && isWs(s.charCodeAt(j))) j--;
        const c = s.charCodeAt(j);
        if (c === RBRACKET) {
            end = j;
            break;
        }
        if (c === QUOTE) {
            j = openingQuote(s, j) - 1;
            if (j < 0) return null;
        } else {
            const valueEnd = j;
            while (j >= 0) {
                const d = s.charCodeAt(j);
                if (d === COLON || isWs(d) || d === COMMA || d === QUOTE || d === RBRACE || d === LBRACE || d === RBRACKET || d === LBRACKET) break;
                j--;
            }
            if (j === valueEnd) return null;
        }
        while (j >= 0 && isWs(s.charCodeAt(j))) j--;
        if (s.charCodeAt(j) !== COLON) return null;
        j--;
        while (j >= 0 && isWs(s.charCodeAt(j))) j--;
        if (s.charCodeAt(j) !== QUOTE) return null;
        j = openingQuote(s, j) - 1;
        if (j < 0) return null;
        while (j >= 0 && isWs(s.charCodeAt(j))) j--;
        if (s.charCodeAt(j) !== COMMA) return null;
        j--;
    }
    if (end < start) return null;
    let meta;
    try { meta = JSON.parse(s.slice(0, start) + s.slice(end)); } catch { return null; }
    if (!meta || !Array.isArray(meta.chat) || meta.chat.length !== 0) return null;
    delete meta.chat;
    return { start, end, meta };
}

/** The room key a save or download request is for, from its body fields. */
export function keyFor(path, meta) {
    if (!meta) return null;
    if (path.includes('/group/')) return meta.id === undefined || meta.id === null ? null : specKey({ type: 'g', id: String(meta.id) });
    if (!meta.avatar_url || meta.file_name === undefined || meta.file_name === null) return null;
    return specKey({ type: 'c', avatar: String(meta.avatar_url), file: String(meta.file_name).replace(/\.jsonl$/, '') });
}

// ------------------------------------------------------------------ the copy

function keepCopy(key, copy) {
    scans.delete(key);
    copies.delete(key);
    copies.set(key, copy);
    // Keep the chat this tab shows and the most recent others; drop the rest.
    for (const old of copies.keys()) {
        if (copies.size <= MAX_COPIES) break;
        if (old !== state.room?.local && old !== key) copies.delete(old);
    }
}

export function dropCopy(key) {
    scans.delete(key);
    copies.delete(key);
}

export function hasCopy(key) {
    return copies.has(key);
}

/** For tests and troubleshooting: the copy's lines. */
export function copyLines(key) {
    return copies.get(key)?.lines ?? null;
}

/** For tests: replaces one line of the copy (with its hashes), as if the copy had gone out of date. */
export function replaceCopyLine(key, index, line) {
    const copy = copies.get(key);
    if (!copy || index < 0 || index >= copy.lines.length) return false;
    copy.lines[index] = line;
    hashLineInto(line, copy.ha, copy.hb, index);
    return true;
}

/**
 * Builds a copy from JSON text holding the chat array, in short slices of idle time.
 * from: index just after "[". A save or patch that comes first cancels it.
 */
function scanInto(key, text, from) {
    const token = {};
    scans.set(key, token);
    copies.delete(key);
    const lines = [];
    const ha = [];
    const hb = [];
    let i = skipWs(text, from);
    if (text.charCodeAt(i) === RBRACKET) {
        keepCopy(key, { lines, ha, hb });
        return;
    }
    const step = () => {
        if (scans.get(key) !== token || !copiesWanted()) {
            if (scans.get(key) === token) scans.delete(key);
            return;
        }
        const t0 = performance.now();
        for (let n = 0; ; n++) {
            if ((n & 31) === 31 && performance.now() - t0 > SLICE_MS) {
                setTimeout(step, 0);
                return;
            }
            const end = skipValue(text, i);
            if (end < 0) {
                scans.delete(key);
                return;
            }
            const line = text.slice(i, end);
            hashLineInto(line, ha, hb, lines.length);
            lines.push(line);
            i = skipWs(text, end);
            const c = text.charCodeAt(i);
            if (c === COMMA) {
                i = skipWs(text, i + 1);
                continue;
            }
            if (c === RBRACKET) {
                keepCopy(key, { lines, ha, hb });
                log.debug(`chat copy ready for ${key}: ${lines.length} lines`);
                return;
            }
            scans.delete(key);
            return;
        }
    };
    step();
}

/** A chat was downloaded (SillyTavern opening or reloading it): its text is the server's current chat. */
export function onChatDownloaded(path, body, text) {
    if (!copiesWanted()) return;
    let meta = null;
    try { meta = typeof body === 'string' ? JSON.parse(body) : null; } catch { return; }
    const key = keyFor(path, meta);
    if (!key) return;
    const i = skipWs(text, 0);
    if (text.charCodeAt(i) !== LBRACKET) {
        dropCopy(key);
        return;
    }
    scanInto(key, text, i + 1);
}

/** Another tab's change, as sent by the plugin (raw line text). */
export function onPatch(key, msg) {
    if (scans.has(key)) {
        // Built from text older than this patch.
        dropCopy(key);
        return;
    }
    const copy = copies.get(key);
    if (!copy) return;
    const at = Number(msg.start) + 1;
    const deleteCount = Number(msg.deleteCount) || 0;
    const items = Array.isArray(msg.items) ? msg.items : [];
    if (!Number.isInteger(at) || at < 1 || at + deleteCount > copy.lines.length || items.some(x => typeof x !== 'string')
        || (msg.header !== null && msg.header !== undefined && typeof msg.header !== 'string')) {
        dropCopy(key);
        return;
    }
    const ia = [];
    const ib = [];
    items.forEach((line, n) => hashLineInto(line, ia, ib, n));
    copy.lines = copy.lines.slice(0, at).concat(items, copy.lines.slice(at + deleteCount));
    copy.ha = copy.ha.slice(0, at).concat(ia, copy.ha.slice(at + deleteCount));
    copy.hb = copy.hb.slice(0, at).concat(ib, copy.hb.slice(at + deleteCount));
    if (typeof msg.header === 'string' && copy.lines.length) {
        copy.lines[0] = msg.header;
        hashLineInto(msg.header, copy.ha, copy.hb, 0);
    }
}

/** Threshold turned negative: no copies are kept. */
export function onThresholdChanged() {
    if (thresholdMB() < 0) {
        copies.clear();
        scans.clear();
    }
}

// ------------------------------------------------------------------ planning a save

/** How far ahead a changed element is looked for among the copy's next lines (lines deleted before it). */
const DELETE_WINDOW = 16;

/**
 * Compares a save body with the copy. Returns the chat after this save (lines and hashes) and the edit list,
 * or null if the body can't be matched to the copy.
 *
 * Unchanged lines at the end are matched first, then the rest is walked from the start: a line equal to the
 * copy's next line is kept; anything else is read as one element and added, and the copy's line it replaces
 * (or lines deleted before it) is dropped. Any alignment gives the same saved chat; a good one only makes the
 * edit list shorter. Kept lines are compared in full, and new elements are read from one element boundary to
 * the next, so the result always splits the request exactly into its elements.
 */
function compare(s, loc, copy) {
    const { start: a, end: z } = loc;
    const L = copy.lines;
    const n = L.length;

    // Unchanged lines at the end.
    let m = n;
    let suffixStart = z;
    while (m > 0) {
        const line = L[m - 1];
        const from = suffixStart - line.length - (suffixStart === z ? 0 : 1);
        if (from < a) break;
        if (!s.startsWith(line, from)) break;
        if (suffixStart !== z && s.charCodeAt(suffixStart - 1) !== COMMA) break;
        if (from !== a && s.charCodeAt(from - 1) !== COMMA) break;
        m--;
        suffixStart = from;
    }
    // The region to walk: [a, regionEnd), ending at the comma before the unchanged end (or at "]").
    const regionEnd = suffixStart === z ? z : (suffixStart === a ? a : suffixStart - 1);
    const matchAt = (line, p) => {
        if (!s.startsWith(line, p)) return false;
        const after = p + line.length;
        return after === regionEnd || (after < regionEnd && s.charCodeAt(after) === COMMA);
    };
    const next = (end) => (end === regionEnd ? regionEnd : end + 1);

    const runs = [];   // ['k', from, to] | ['d', count] | ['a', [lines]]
    const keep = (index) => {
        const last = runs[runs.length - 1];
        if (last && last[0] === 'k' && last[2] === index) last[2] = index + 1;
        else runs.push(['k', index, index + 1]);
    };
    const drop = (count) => {
        const last = runs[runs.length - 1];
        if (last && last[0] === 'd') last[1] += count;
        else runs.push(['d', count]);
    };
    const add = (line) => {
        const last = runs[runs.length - 1];
        if (last && last[0] === 'a') last[1].push(line);
        else runs.push(['a', [line]]);
    };

    let pos = a;
    let k = 0;
    while (pos < regionEnd) {
        if (k < m && matchAt(L[k], pos)) {
            keep(k);
            pos = next(pos + L[k].length);
            k++;
            continue;
        }
        const end = skipValue(s, pos);
        if (end < 0 || end > regionEnd || (end < regionEnd && s.charCodeAt(end) !== COMMA)) return null;
        const element = detach(s.slice(pos, end));
        const after = next(end);
        if (end < regionEnd && after >= regionEnd) return null;   // a comma right before the end
        // Lines deleted before this one?
        let found = 0;
        for (let j = 1; j <= DELETE_WINDOW && k + j < m; j++) {
            if (L[k + j] === element) {
                found = j;
                break;
            }
        }
        if (found) {
            drop(found);
            keep(k + found);
            k += found + 1;
            pos = after;
            continue;
        }
        add(element);
        // An insertion if the copy's line comes right after it; otherwise it replaces the copy's line.
        if (k < m && !(after < regionEnd && matchAt(L[k], after))) {
            drop(1);
            k++;
        }
        pos = after;
    }
    if (pos !== regionEnd) return null;
    if (k < m) drop(m - k);
    if (m < n) runs.push(['k', m, n]);

    const lines = [];
    const ha = [];
    const hb = [];
    const ops = [];
    let addChars = 0;
    for (const run of runs) {
        if (run[0] === 'k') {
            for (let i = run[1]; i < run[2]; i++) {
                lines.push(L[i]);
                ha.push(copy.ha[i]);
                hb.push(copy.hb[i]);
            }
            ops.push(`["k",${run[2] - run[1]},${runFingerprint(copy.ha, copy.hb, run[1], run[2]).join(',')}]`);
        } else if (run[0] === 'd') {
            ops.push(`["d",${run[1]}]`);
        } else {
            for (const line of run[1]) {
                hashLineInto(line, ha, hb, lines.length);
                lines.push(line);
                addChars += line.length + 1;
            }
            ops.push(`["a",${run[1].join(',')}]`);
        }
    }
    return { final: { lines, ha, hb }, ops, addChars, chatChars: z - a };
}

/**
 * Decides how to send a chat save.
 * Returns { key, final, body } where body is the incremental request (or null for a full save), and final
 * is what the copy becomes once the save succeeds (null: rebuild it from the request after saving).
 */
export function planSave(path, text, loc) {
    const key = loc ? keyFor(path, loc.meta) : null;
    if (!key || !copiesWanted()) return { key, final: null, body: null, reason: thresholdMB() < 0 ? 'off' : 'inactive' };
    const copy = scans.has(key) ? null : copies.get(key);
    if (!copy) return { key, final: null, body: null };
    let result = null;
    try {
        result = compare(text, loc, copy);
    } catch (error) {
        log.debug('incremental save: compare failed', error);
    }
    if (!result) {
        log.debug('incremental save: request does not match the copy; full save');
        return { key, final: null, body: null };
    }
    const threshold = thresholdMB();
    const size = state.room?.local === key && Number.isFinite(state.room.size) ? state.room.size : text.length;
    let reason = null;
    if (!pluginSupportsIncremental()) reason = 'plugin';
    else if (size <= threshold * MIB) reason = 'small';
    else if (result.addChars > result.chatChars * MAX_DELTA_SHARE) reason = 'large-change';
    if (reason) {
        log.debug(`full save (${reason}): size ${size}, adding ${result.addChars} of ${result.chatChars} characters`);
        return { key, final: result.final, body: null, reason };
    }
    const { lines, ha, hb } = result.final;
    const fp = runFingerprint(ha, hb, 0, lines.length);
    const body = `{"lts_inc":1,"meta":${JSON.stringify(loc.meta)},"count":${lines.length},"fp":[${fp[0]},${fp[1]}],"ops":[${result.ops.join(',')}]}`;
    return { key, final: result.final, body };
}

/** An incremental save that only adds messages to the chat as the server has it. Null without a matching copy. */
export function appendBody(key, meta, lines, baseLength) {
    const copy = copies.get(key);
    const n = copy?.lines.length;
    if (!copy || n !== baseLength || !pluginSupportsIncremental()) return null;
    const ha = copy.ha.slice();
    const hb = copy.hb.slice();
    lines.forEach((line, i) => hashLineInto(line, ha, hb, n + i));
    const fp = runFingerprint(ha, hb, 0, ha.length);
    return `{"lts_inc":1,"meta":${JSON.stringify(meta)},"count":${ha.length},"fp":[${fp[0]},${fp[1]}],"ops":[["k",${n},${runFingerprint(copy.ha, copy.hb, 0, n).join(',')}],["a",${lines.join(',')}]]}`;
}

/** After a successful save: the server now has this chat. */
export function saved(key, final, text, loc) {
    if (!key) return;
    if (!copiesWanted()) {
        dropCopy(key);
        return;
    }
    if (final) keepCopy(key, final);
    else if (loc && key === state.room?.local) scanInto(key, text, loc.start);
}

// ------------------------------------------------------------------ request bodies

/** The text of a request body, decoding SillyTavern's gzip compression. Null if it can't be read. */
export async function requestText(init) {
    const body = init?.body;
    if (typeof body === 'string') return body;
    let bytes = null;
    if (body instanceof Uint8Array) bytes = body;
    else if (body instanceof ArrayBuffer) bytes = new Uint8Array(body);
    else if (ArrayBuffer.isView(body)) bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    else if (body instanceof Blob) bytes = new Uint8Array(await body.arrayBuffer());
    if (!bytes) return null;
    const encoding = String(new Headers(init.headers ?? {}).get('Content-Encoding') ?? '').trim().toLowerCase();
    try {
        if (encoding === 'gzip') {
            if (typeof DecompressionStream === 'undefined') return null;
            const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
            return await new Response(stream).text();
        }
        if (encoding && encoding !== 'identity') return null;
        return new TextDecoder().decode(bytes);
    } catch {
        return null;
    }
}
