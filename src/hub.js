import { randomUUID, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import sanitize from 'sanitize-filename';

import {
    PROTOCOL, VERSION, WS_PATH, TICKET_TTL_MS, HEARTBEAT_MS, CLIENT_GRACE_MS, STOP_GRACE_MS,
    ROOM_EMPTY_GRACE_MS, IDLE_LOCK_LEASE_MS, STREAM_BUFFER_CAP, STREAM_RETENTION_MS, PATCH_MAX_BYTES,
    PATCH_MAX_ITEMS, ROOM_CACHE_LIMIT, DEFAULT_MAX_DURATION_MS, TASK_CLAIM_TIMEOUT_MS, CACHE_BYTE_BUDGET, PENDING_MAX_AGE_MS,
    GENERATE_TARGETS, SAVE_TARGETS, JOURNAL_MS, SHUTDOWN_REPLY_MS, SHUTDOWN_SAVES_MS,
} from './constants.js';
import { log } from './log.js';
import { diffChat, diffSize } from './diff.js';
import { hashLineInto, hashLines, runFingerprint } from './fingerprint.js';
import { captureOrigin, loopbackPost, readBody, copyHeaders } from './loopback.js';
import { Store } from './store.js';
import { Watchers } from './watcher.js';

const OWNER_POLICIES = new Set(['continue', 'room-empty', 'owner-leaves']);
const OP_KINDS = new Set(['generate', 'impersonate', 'write']);

function now() {
    return Date.now();
}

function isOpen(ws) {
    return ws && ws.readyState === WebSocket.OPEN;
}

/**
 * Normalizes a room spec sent by a client or derived from a save request.
 * @param {any} spec
 * @returns {{ type: 'c', avatar: string, file: string } | { type: 'g', id: string } | null}
 */
export function normalizeSpec(spec) {
    if (!spec || typeof spec !== 'object') return null;
    if (spec.type === 'g' && spec.id !== undefined && spec.id !== null && String(spec.id)) {
        const id = String(spec.id);
        if (id.length > MAX_SPEC_PART) return null;
        return { type: 'g', id };
    }
    if (spec.type === 'c' && spec.avatar && spec.file) {
        const avatar = String(spec.avatar);
        const file = String(spec.file);
        // These become folder and file names inside the user's chats folder, so nothing path-like is accepted.
        if (avatar.length > MAX_SPEC_PART || file.length > MAX_SPEC_PART) return null;
        if (!isSafeName(avatar) || !isSafeName(file)) return null;
        return { type: 'c', avatar, file };
    }
    return null;
}

const MAX_SPEC_PART = 255;

function isSafeName(name) {
    return !/[\\/\0]/.test(name) && name !== '.' && name !== '..';
}

export function specKey(spec) {
    return spec.type === 'g' ? `g:${spec.id}` : `c:${spec.avatar}/${spec.file}`;
}

function chatFilePath(spec, dirs) {
    if (spec.type === 'g') {
        return path.join(dirs.groupChats, sanitize(`${spec.id}.jsonl`));
    }
    const root = path.resolve(dirs.chats);
    const full = path.resolve(root, String(spec.avatar).replace('.png', ''), sanitize(`${spec.file}.jsonl`));
    // Defence in depth: never leave this user's chats folder, whatever the names look like.
    if (!full.startsWith(root + path.sep)) throw new Error('chat path escapes the chats folder');
    return full;
}

function readChatLines(filePath) {
    let content = '';
    try {
        content = fs.readFileSync(filePath, 'utf8');
    } catch {
        return [];
    }
    const lines = [];
    for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        try {
            JSON.parse(line);
            lines.push(line);
        } catch { /* skip unreadable line, same as SillyTavern */ }
    }
    return lines;
}

/** Same as the "bytes" package SillyTavern uses for chat sizes ("1.21KB"). */
function formatBytes(n) {
    const units = [['PB', 1024 ** 5], ['TB', 1024 ** 4], ['GB', 1024 ** 3], ['MB', 1024 ** 2], ['KB', 1024]];
    const value = Math.abs(Number(n) || 0);
    for (const [unit, size] of units) {
        if (value >= size) return `${(n / size).toFixed(2).replace(/(?:\.0*|(\.[^0]+)0+)$/, '$1')}${unit}`;
    }
    return `${Math.round(n)}B`;
}

const MAX_PREVIEW_CHARS = 20_000;

/**
 * What SillyTavern's chat lists show for a chat (mirrors getChatInfo in its chats endpoint),
 * so other tabs can update a list entry in place. Null if the chat file is gone.
 */
function chatListInfo(lines, filePath) {
    let size;
    let mtimeMs;
    try {
        const st = fs.statSync(filePath);
        size = st.size;
        mtimeMs = st.mtimeMs;
    } catch {
        return null;
    }
    const info = { chat_items: 0, mes: '[The chat is empty]', last_mes: mtimeMs, file_size: formatBytes(size) };
    if (!lines.length) return info;
    let last = null;
    try { last = JSON.parse(lines[lines.length - 1]); } catch { /* unreadable */ }
    if (last && (last.name || last.character_name || last.chat_metadata)) {
        info.chat_items = lines.length - 1;
        info.mes = String(last.mes || '[The message is empty]').slice(0, MAX_PREVIEW_CHARS);
        info.last_mes = last.send_date || new Date(Math.round(mtimeMs)).toISOString();
    } else {
        info.chat_items = Math.max(lines.length - 2, 0);
        info.mes = '[The message is empty]';
    }
    return info;
}

/**
 * How long the model thought, the way SillyTavern counts it: from the request until the reply text started.
 * contentStartByte: where the reply text starts in the stream (null: it thought until the end; missing or
 * negative: unknown). Uses the
 * arrival time the plugin recorded for that part of the stream; null if it can't tell.
 */
function thinkingDuration(stream, contentStartByte) {
    // Not sent (an older extension): unknown.
    if (!stream || !stream.chunkTimes?.length || contentStartByte === undefined) return null;
    let at;
    if (contentStartByte === null) {
        if (stream.truncated) return null;
        at = stream.chunkTimes[stream.chunkTimes.length - 1];
    } else {
        const offset = Number(contentStartByte);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset >= stream.bytes) return null;
        let lo = 0;
        let hi = stream.chunkEnds.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (stream.chunkEnds[mid] > offset) hi = mid;
            else lo = mid + 1;
        }
        at = stream.chunkTimes[lo];
    }
    return Math.max(0, Math.round(at - stream.createdAt));
}

/** Updates per-line hashes for a chat change described by diffChat, hashing only the new lines. */
function spliceHashes(old, lines, diff) {
    const inserted = hashLines(diff.insert);
    const at = diff.start + 1;
    const ha = old.ha.slice(0, at).concat(inserted.ha, old.ha.slice(at + diff.deleteCount));
    const hb = old.hb.slice(0, at).concat(inserted.hb, old.hb.slice(at + diff.deleteCount));
    if (diff.header && lines.length) hashLineInto(lines[0], ha, hb, 0);
    if (ha.length !== lines.length) return null;
    return { for: lines, ha, hb };
}

/** What this plugin version supports beyond protocol 2; sent in /info and the welcome message. */
export const FEATURES = ['ws', 'sse', 'generate-proxy', 'save-proxy', 'orphan-commit', 'watcher', 'inc-save', 'implicit-op'];

/** Whether a message holds the beginning of the reply a task received. */
function sameStart(mes, task) {
    const start = String(task.committing ?? '').trim().slice(0, 40);
    return start.length > 0 && mes.trim().startsWith(start.slice(0, Math.max(1, Math.min(start.length, mes.trim().length))));
}

/** A closing page may still have a last save on its way. */
const BYE_GRACE_MS = 1_000;

const MAX_TICKETS = 500;
const MAX_SSE_BACKLOG = 4 * 1024 * 1024;
const MAX_WS_BACKLOG = 16 * 1024 * 1024;

/** Identifies the current version of a file (size + modification time), or null if it can't be read. */
function fileKey(filePath) {
    try {
        const st = fs.statSync(filePath, { bigint: true });
        return `${st.size}:${st.mtimeNs}`;
    } catch {
        return null;
    }
}

function safeSend(ws, message) {
    if (!isOpen(ws)) return false;
    try {
        // A tab that can't keep up skips intermediate stream snapshots (each holds the full text),
        // and is cut off if it falls far behind; it reconnects and resyncs.
        if (ws.isSse) {
            if (ws.res.writableLength > MAX_SSE_BACKLOG) {
                ws.terminate();
                return false;
            }
            if (message.t === 'stream.state' && ws.res.writableNeedDrain) return true;
        } else if (ws.bufferedAmount > MAX_WS_BACKLOG) {
            ws.terminate();
            return false;
        }
        ws.send(JSON.stringify(message));
        return true;
    } catch (error) {
        log.debug('send failed', error.message);
        return false;
    }
}

/**
 * Server-Sent Events transport. Exposes the same small surface the hub uses on a
 * WebSocket (readyState, send, close, terminate), so rooms, locks and streams never
 * need to know which transport a tab is on.
 */
class SseTransport {
    constructor(res) {
        this.res = res;
        this.readyState = WebSocket.OPEN;
        this.isSse = true;
    }

    #write(text) {
        if (this.readyState !== WebSocket.OPEN) throw new Error('sse closed');
        this.res.write(text);
        this.res.flush?.();
    }

    send(data) {
        this.#write(`data: ${data}\n\n`);
    }

    /** Named event so the browser can watch for liveness (comments are invisible to EventSource). */
    ping() {
        this.#write('event: ping\ndata: 1\n\n');
    }

    close() {
        if (this.readyState === WebSocket.CLOSED) return;
        this.readyState = WebSocket.CLOSING;
        try { this.res.end(); } catch { /* ignore */ }
    }

    terminate() {
        this.readyState = WebSocket.CLOSED;
        try { this.res.destroy(); } catch { /* ignore */ }
    }
}

/**
 * The central coordinator: sockets, rooms, operation locks, streams, commits.
 */
export class Hub {
    /** @param {{ dataDir: string }} options */
    constructor({ dataDir }) {
        this.epoch = randomUUID();
        /** @type {Map<string, { handle: string, dirs: any, expires: number }>} */
        this.tickets = new Map();
        /** @type {Map<string, any>} tabId -> client */
        this.clients = new Map();
        /** @type {Map<string, { handle: string, dirs: any, clients: Set<any> }>} */
        this.users = new Map();
        /** @type {Map<string, any>} */
        this.rooms = new Map();
        /** @type {Map<string, any>} */
        this.ops = new Map();
        /** @type {Map<string, any>} */
        this.streams = new Map();
        /** @type {Map<string, any>} */
        this.tasks = new Map();
        /** @type {Map<string, Record<string, any>>} handle -> markers */
        this.markers = new Map();
        this.recentNotices = new Map();
        /** Set when SillyTavern's own IP whitelist refuses this plugin's calls back into the server. */
        this.loopbackBlocked = false;
        this.loopbackBlockedAt = 0;
        /** @type {Map<string, number>} room key -> last revision of a room dropped from memory */
        this.revTombstones = new Map();
        this.servers = [];
        /** @type {Set<SseTransport>} */
        this.sseTransports = new Set();
        this.store = new Store(dataDir);
        this.watchers = new Watchers(this);
        this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
        this.heartbeat = setInterval(() => this.#heartbeat(), HEARTBEAT_MS);
        this.heartbeat.unref?.();

        for (const task of this.store.loadTasks()) {
            // Leftovers from long ago (plugin or extension removed and re-added later) are discarded, not replayed.
            if (now() - (Number(task.createdAt) || 0) > PENDING_MAX_AGE_MS) {
                this.store.deleteTask(task.handle, task.taskId);
                continue;
            }
            task.claimedBy = null;
            this.tasks.set(task.taskId, task);
        }
        if (this.tasks.size) log.info(`Loaded ${this.tasks.size} pending commit task(s).`);
    }

    // ------------------------------------------------------------------ transport

    /**
     * Issues a one-time WebSocket ticket for an authenticated request.
     * @param {import('express').Request} req
     */
    issueTicket(req) {
        this.#attachUpgrade(req);
        const ticket = randomBytes(24).toString('hex');
        this.tickets.set(ticket, {
            handle: req.user.profile.handle,
            dirs: req.user.directories,
            expires: now() + TICKET_TTL_MS,
        });
        for (const [key, value] of this.tickets) {
            if (value.expires < now()) this.tickets.delete(key);
        }
        // A tab only ever needs one ticket at a time; if something loops, the oldest are dropped.
        while (this.tickets.size > MAX_TICKETS) this.tickets.delete(this.tickets.keys().next().value);
        return ticket;
    }

    /** Consumes a one-time ticket; returns its record or null if unknown/expired. */
    #takeTicket(key) {
        const ticket = this.tickets.get(key);
        this.tickets.delete(key);
        if (!ticket || ticket.expires < now()) return null;
        return ticket;
    }

    /**
     * GET /events — the Server-Sent Events fallback for networks that block WebSockets.
     * The hello fields travel in the query string; the ticket is consumed here.
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     */
    openEventStream(req, res) {
        const ticket = this.#takeTicket(String(req.query.ticket || ''));
        const handle = req.user?.profile?.handle;
        if (!ticket || !handle || handle !== ticket.handle) return res.sendStatus(401);

        res.status(200).set({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();
        req.socket?.setNoDelay?.(true);
        req.socket?.setTimeout?.(0);

        const transport = new SseTransport(res);
        this.sseTransports.add(transport);
        // Opening comment pads past proxies that wait for a first chunk.
        try { res.write(`: live-tab-sync ${' '.repeat(512)}\n\n`); res.flush?.(); } catch { /* ignore */ }

        const hello = {
            protocol: Number(req.query.protocol),
            tabId: String(req.query.tabId || ''),
            instance: String(req.query.instance || ''),
            label: String(req.query.label || ''),
        };
        const client = this.#registerClient(transport, ticket, hello);
        res.on('close', () => {
            transport.readyState = WebSocket.CLOSED;
            this.sseTransports.delete(transport);
            if (client) this.#onSocketClose(client, transport);
        });
        if (!client) transport.close();
    }

    /**
     * POST /send — carries a tab's message to the hub when the tab is on SSE.
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     */
    handleSend(req, res) {
        const handle = req.user?.profile?.handle;
        const client = this.clients.get(String(req.body?.tabId || ''));
        if (!client || !handle || client.handle !== handle || !client.ws?.isSse) return res.sendStatus(410);
        const msg = req.body?.msg;
        if (!msg || typeof msg !== 'object') return res.sendStatus(400);
        try {
            this.#onMessage(client, msg);
        } catch (error) {
            log.error('Message handler failed', msg?.t, error);
        }
        res.sendStatus(204);
    }

    #attachUpgrade(req) {
        const server = req.socket?.server ?? req.connection?.server;
        if (!server || this.servers.some(([s]) => s === server)) return;
        const handler = (request, socket, head) => {
            let url;
            try {
                url = new URL(request.url, 'http://localhost');
            } catch {
                return;
            }
            if (url.pathname !== WS_PATH) {
                if (server.listenerCount('upgrade') === 1) socket.destroy();
                return;
            }
            // Debug switch that imitates a proxy refusing WebSocket upgrades (used to test the SSE fallback).
            if (process.env.LTS_DISABLE_WS) {
                socket.destroy();
                return;
            }
            const ticket = this.#takeTicket(url.searchParams.get('ticket') || '');
            if (!ticket) {
                socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
                socket.destroy();
                return;
            }
            this.wss.handleUpgrade(request, socket, head, (ws) => this.#onSocket(ws, ticket));
        };
        server.on('upgrade', handler);
        this.servers.push([server, handler]);
        log.debug('WebSocket upgrade handler attached');
    }

    #onSocket(ws, ticket) {
        ws.isAlive = true;
        ws.on('pong', () => { ws.isAlive = true; });
        let client = null;
        const helloTimer = setTimeout(() => { if (!client) ws.terminate(); }, 10_000);
        ws.on('message', (data) => {
            let msg;
            try {
                msg = JSON.parse(String(data));
            } catch {
                return;
            }
            if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
            if (!client) {
                if (msg.t !== 'hello') return;
                clearTimeout(helloTimer);
                client = this.#registerClient(ws, ticket, msg);
                return;
            }
            try {
                this.#onMessage(client, msg);
            } catch (error) {
                log.error('Message handler failed', msg?.t, error);
            }
        });
        ws.on('close', () => {
            clearTimeout(helloTimer);
            if (client) this.#onSocketClose(client, ws);
        });
        ws.on('error', (error) => log.debug('socket error', error.message));
    }

    #heartbeat() {
        this.#sweepRooms();
        for (const ws of this.wss.clients) {
            if (!ws.isAlive) {
                ws.terminate();
                continue;
            }
            ws.isAlive = false;
            try { ws.ping(); } catch { /* ignore */ }
        }
        for (const transport of this.sseTransports) {
            try {
                transport.ping();
            } catch {
                transport.terminate();
            }
        }
    }

    #registerClient(ws, ticket, hello) {
        if (hello.protocol !== PROTOCOL) {
            safeSend(ws, { t: 'error', code: 'protocol', expected: PROTOCOL });
            ws.close();
            return null;
        }
        let tabId = typeof hello.tabId === 'string' && /^[\w-]{8,64}$/.test(hello.tabId) ? hello.tabId : randomUUID();
        const instance = String(hello.instance || '').slice(0, 64);
        let client = this.clients.get(tabId);
        let resumed = false;

        if (client) {
            if (client.handle === ticket.handle && client.instance === instance) {
                clearTimeout(client.graceTimer);
                client.graceTimer = null;
                if (client.ws && client.ws !== ws) {
                    try { client.ws.terminate(); } catch { /* ignore */ }
                }
                client.ws = ws;
                client.left = false;
                resumed = true;
            } else if (isOpen(client.ws)) {
                // Duplicated browser tab (sessionStorage was copied): give the newcomer a fresh id.
                tabId = randomUUID();
                client = null;
            } else {
                this.#finalizeGone(client);
                client = null;
            }
        }

        if (!client) {
            client = {
                tabId,
                instance,
                handle: ticket.handle,
                dirs: ticket.dirs,
                ws,
                room: null,
                lastActiveAt: now(),
                graceTimer: null,
                label: String(hello.label || '').slice(0, 80),
            };
            this.clients.set(tabId, client);
        }

        let user = this.users.get(client.handle);
        if (!user) {
            user = { handle: client.handle, dirs: client.dirs, clients: new Set() };
            this.users.set(client.handle, user);
        }
        user.dirs = client.dirs;
        user.clients.add(client);
        this.watchers.ensure(client.handle, client.dirs);
        // A tab whose connection was down for a while, but whose reply kept arriving, still owns that reply.
        let ownedOp = null;
        for (const op of this.ops.values()) {
            if (op.owner && op.owner !== client && op.owner.tabId === tabId && op.owner.instance === instance && op.owner.handle === client.handle) op.owner = client;
            if (op.owner === client && !op.orphaned && !op.pendingCommit) ownedOp = op.opId;
        }

        safeSend(ws, {
            t: 'welcome',
            epoch: this.epoch,
            tabId,
            resumed,
            protocol: PROTOCOL,
            version: VERSION,
            features: FEATURES,
            ownedOp,
        });

        if (resumed && client.room) {
            this.#sendJoined(client, client.room);
        }

        this.#assignPendingTasks(client.handle);
        log.debug(`client ${tabId} ${resumed ? 'resumed' : 'connected'} (${client.handle})`);
        return client;
    }

    #onSocketClose(client, ws) {
        if (client.ws !== ws) return;
        client.ws = null;
        if (client.room) this.#checkRoomEmpty(client.room);
        clearTimeout(client.graceTimer);
        client.graceTimer = setTimeout(() => this.#finalizeGone(client), CLIENT_GRACE_MS);
    }

    #finalizeGone(client) {
        clearTimeout(client.graceTimer);
        client.graceTimer = null;
        if (this.clients.get(client.tabId) === client) this.clients.delete(client.tabId);
        this.users.get(client.handle)?.clients.delete(client);
        if (client.room) this.#leaveRoom(client, client.room);

        for (const op of [...this.ops.values()]) {
            if (op.owner === client) this.#onOwnerGone(op);
        }
        for (const task of this.tasks.values()) {
            if (task.claimedBy === client.tabId) {
                task.claimedBy = null;
                this.#assignOrPersist(task);
            }
        }
        log.debug(`client ${client.tabId} gone`);
    }

    #send(client, message) {
        return safeSend(client?.ws, message);
    }

    #broadcastRoom(room, message, except = null) {
        for (const member of room.members) {
            if (member !== except) this.#send(member, message);
        }
    }

    #dirsFor(handle) {
        return this.users.get(handle)?.dirs ?? null;
    }

    #broadcastUser(handle, message, except = null) {
        const user = this.users.get(handle);
        if (!user) return;
        for (const client of user.clients) {
            if (client !== except) this.#send(client, message);
        }
    }

    // ------------------------------------------------------------------ rooms

    /**
     * @param {string} handle
     * @param {any} spec normalized spec
     * @param {any} dirs
     */
    getRoom(handle, spec, dirs) {
        const local = specKey(spec);
        const key = `${handle}|${local}`;
        let room = this.rooms.get(key);
        if (!room) {
            room = {
                key,
                local,
                handle,
                spec,
                dirs,
                filePath: chatFilePath(spec, dirs),
                members: new Set(),
                locks: new Map(),
                rev: this.revTombstones.has(key) ? this.revTombstones.get(key) + 1 : 0,
                cache: null,
                op: null,
                queue: Promise.resolve(),
                emptyTimer: null,
                lastUsed: now(),
            };
            this.rooms.set(key, room);
        }
        room.lastUsed = now();
        return room;
    }

    findRoomByLocal(handle, local) {
        return this.rooms.get(`${handle}|${local}`) ?? null;
    }

    #ensureCache(room) {
        if (!room.cache) {
            room.cache = readChatLines(room.filePath);
            this.#fileSize(room, true);
            this.#trimCaches();
        }
        return room.cache;
    }

    /** Per-line fingerprint hashes of the room's cached lines (memoised per cache array). */
    #hashesFor(room, cache) {
        if (room.hashes?.for !== cache) {
            const { ha, hb } = hashLines(cache);
            room.hashes = { for: cache, ha, hb };
        }
        return room.hashes;
    }

    /** The chat file's size in bytes as last seen, or null if it can't be read. */
    #fileSize(room, refresh = false) {
        if (refresh || room.fileSize === undefined) {
            try { room.fileSize = fs.statSync(room.filePath).size; } catch { room.fileSize = null; }
        }
        return room.fileSize;
    }

    /** Approximate size of a room's cached chat in characters (memoised per cache array). */
    #cacheBytes(room) {
        if (!room.cache) return 0;
        if (room.cacheSizeFor !== room.cache) {
            let size = 0;
            for (const line of room.cache) size += line.length;
            room.cacheSize = size;
            room.cacheSizeFor = room.cache;
        }
        return room.cacheSize;
    }

    /**
     * Drops idle rooms (nobody in them, nothing running) when there are too many or their cached chats
     * take too much memory. Rooms with tabs in them are never dropped.
     */
    #trimCaches() {
        const idle = [...this.rooms.values()].filter(r => r.cache && r.members.size === 0 && !r.op && !r.busy);
        idle.sort((a, b) => a.lastUsed - b.lastUsed);
        let total = idle.reduce((sum, r) => sum + this.#cacheBytes(r), 0);
        let count = idle.length;
        for (const room of idle) {
            if (count <= ROOM_CACHE_LIMIT && total <= CACHE_BYTE_BUDGET) break;
            total -= this.#cacheBytes(room);
            count--;
            this.#forgetRoom(room);
        }
    }

    /**
     * Drops a room from memory. Its revision number is remembered so that a room recreated later continues
     * above it: a tab that was away then sees a higher revision and reloads instead of assuming nothing changed.
     */
    #forgetRoom(room) {
        this.rooms.delete(room.key);
        this.revTombstones.delete(room.key);
        this.revTombstones.set(room.key, room.rev);
        while (this.revTombstones.size > 2000) this.revTombstones.delete(this.revTombstones.keys().next().value);
    }

    /** Removes rooms that were created but never cached and have been unused for a while. */
    #sweepRooms() {
        const cutoff = now() - 10 * 60_000;
        for (const room of this.rooms.values()) {
            if (!room.cache && room.members.size === 0 && !room.op && !room.busy && room.lastUsed < cutoff) this.#forgetRoom(room);
        }
    }

    /** Runs a function serialized with all other writes for a room. */
    #enqueue(room, fn) {
        room.busy = (room.busy || 0) + 1;
        const run = room.queue.then(fn, fn);
        room.queue = run.catch(() => { });
        room.queue.then(() => { room.busy--; });
        return run;
    }

    #joinRoom(client, spec) {
        const room = this.getRoom(client.handle, spec, client.dirs);
        if (client.room && client.room !== room) this.#leaveRoom(client, client.room);
        client.room = room;
        room.members.add(client);
        clearTimeout(room.emptyTimer);
        room.emptyTimer = null;
        this.#sendJoined(client, room);
        this.#broadcastPresence(room);

        const op = room.op;
        if (op && !op.owner && (op.orphaned || op.pendingCommit)) {
            this.#adopt(op, client);
        }
    }

    #sendJoined(client, room) {
        this.#enqueue(room, () => {
            const cache = this.#ensureCache(room);
            const marker = this.markers.get(room.handle)?.[room.local] ?? this.#loadMarkers(room.handle)[room.local];
            this.#send(client, {
                t: 'joined',
                room: room.local,
                rev: room.rev,
                epoch: this.epoch,
                count: Math.max(cache.length - 1, 0),
                size: this.#fileSize(room),
                op: this.#opInfo(room.op),
                live: room.op?.live ?? null,
                pending: [...this.tasks.values()].some(t => t.handle === room.handle && t.room === room.local),
                members: room.members.size,
                locks: this.#lockList(room),
                postprocess: this.#offerMarker(client, room, marker),
            });
        });
    }

    /** The side effects a finished reply still needs are given to one tab only, also when several join at once. */
    #offerMarker(client, room, marker) {
        if (!marker) return null;
        const offered = room.markerOffer;
        if (offered && offered.marker === marker && offered.tabId !== client.tabId && now() - offered.at < 30_000 && isOpen(this.clients.get(offered.tabId)?.ws)) return null;
        room.markerOffer = { marker, tabId: client.tabId, at: now() };
        return marker;
    }

    #leaveRoom(client, room) {
        this.#releaseLocks(client, room);
        room.members.delete(client);
        if (client.room === room) client.room = null;
        this.#broadcastPresence(room);
        this.#checkRoomEmpty(room);
    }

    // ------------------------------------------------------------------ edit locks
    // A soft lock per message: the tab editing a message holds it, other tabs see it as "being edited".

    #lockList(room) {
        return [...room.locks].map(([mesId, tabId]) => {
            const holder = this.clients.get(tabId);
            return { mesId, tabId, label: holder?.label ?? '' };
        });
    }

    #broadcastLocks(room) {
        this.#broadcastRoom(room, { t: 'edit.locks', room: room.local, locks: this.#lockList(room) });
    }

    #onEditLock(client, msg) {
        const room = client.room;
        const mesId = Number(msg.mesId);
        if (!room || !Number.isInteger(mesId) || mesId < 0) {
            this.#send(client, { t: 'edit.lock.result', reqId: msg.reqId, ok: false, reason: 'no-room' });
            return;
        }
        const holderId = room.locks.get(mesId);
        if (holderId && holderId !== client.tabId && room.members.has(this.clients.get(holderId))) {
            const holder = this.clients.get(holderId);
            this.#send(client, { t: 'edit.lock.result', reqId: msg.reqId, ok: false, reason: 'held', by: { tabId: holderId, label: holder?.label ?? '' } });
            return;
        }
        room.locks.set(mesId, client.tabId);
        this.#send(client, { t: 'edit.lock.result', reqId: msg.reqId, ok: true, mesId });
        this.#broadcastLocks(room);
    }

    #onEditUnlock(client, msg) {
        const room = client.room;
        const mesId = Number(msg.mesId);
        if (!room || room.locks.get(mesId) !== client.tabId) return;
        room.locks.delete(mesId);
        this.#broadcastLocks(room);
    }

    #releaseLocks(client, room) {
        let changed = false;
        for (const [mesId, tabId] of room.locks) {
            if (tabId === client.tabId) {
                room.locks.delete(mesId);
                changed = true;
            }
        }
        if (changed) this.#broadcastLocks(room);
    }

    /** Keeps lock positions pointing at the same messages after a change to the chat. */
    #adjustLocks(room, diff) {
        if (!room.locks.size) return;
        const moved = new Map();
        for (const [mesId, tabId] of room.locks) {
            if (mesId < diff.start) moved.set(mesId, tabId);
            else if (mesId >= diff.start + diff.deleteCount) moved.set(mesId + diff.insert.length - diff.deleteCount, tabId);
            else if (diff.deleteCount === diff.insert.length) moved.set(mesId, tabId); // replaced in place
            // else: the message was removed, so its lock goes with it
        }
        room.locks = moved;
        this.#broadcastLocks(room);
    }

    #clearLocks(room) {
        if (!room.locks.size) return;
        room.locks.clear();
        this.#broadcastLocks(room);
    }

    #broadcastPresence(room) {
        const tabs = [...room.members].map(c => ({ tabId: c.tabId, label: c.label, lastActiveAt: c.lastActiveAt }));
        this.#broadcastRoom(room, { t: 'presence', room: room.local, members: tabs.length, tabs });
    }

    #liveMembers(room) {
        // The tab that started an orphaned op is known to be gone even if its socket hasn't closed yet.
        const gone = room.op?.previousOwner ?? null;
        return [...room.members].filter(c => c !== gone && isOpen(c.ws));
    }

    #checkRoomEmpty(room) {
        const op = room.op;
        if (this.#liveMembers(room).length > 0 || !op || !op.orphaned || op.policy !== 'room-empty') return;
        if (!op.stream || op.stream.done) return;
        if (room.emptyTimer) return; // already counting down
        log.debug(`room ${room.local} has no tabs left; stopping in ${ROOM_EMPTY_GRACE_MS} ms unless one rejoins`);
        room.emptyTimer = setTimeout(() => {
            room.emptyTimer = null;
            if (this.#liveMembers(room).length === 0 && op.stream && !op.stream.done) {
                log.info('Stopping orphaned generation: no tabs left in the chat.');
                this.#abortStream(op.stream, 'room-empty');
            }
        }, ROOM_EMPTY_GRACE_MS);
    }

    #opInfo(op) {
        if (!op) return null;
        return {
            opId: op.opId,
            kind: op.kind,
            ownerTab: op.owner?.tabId ?? null,
            orphaned: op.orphaned,
            pendingCommit: op.pendingCommit,
            streaming: !!(op.stream && !op.stream.done),
            startedAt: op.startedAt,
        };
    }

    // ------------------------------------------------------------------ messages

    #onMessage(client, msg) {
        if (msg.t !== 'activity' && msg.t !== 'ping') client.lastActiveAt = now();
        if (msg.t !== 'bye') client.left = false;
        switch (msg.t) {
            case 'activity':
                client.lastActiveAt = now();
                break;
            case 'bye':
                // The page is closing: no need to wait and see whether it reconnects.
                client.left = true;
                setTimeout(() => { if (client.left && this.clients.get(client.tabId) === client) this.#finalizeGone(client); }, BYE_GRACE_MS);
                break;
            case 'op.target':
                this.#onOpTarget(client, msg);
                break;
            case 'ping':
                // Liveness probe from a tab that just woke up or suspects its connection died.
                this.#send(client, { t: 'pong', reqId: msg.reqId });
                break;
            case 'op.group': {
                // The generation turned out to be a group reply chain (known to the tab only after it starts).
                const op = this.ops.get(String(msg.opId || ''));
                if (op && op.owner === client) {
                    op.genType = 'group';
                    if (op.task) op.task.genType = 'group';
                }
                break;
            }
            case 'edit.lock':
                this.#onEditLock(client, msg);
                break;
            case 'edit.unlock':
                this.#onEditUnlock(client, msg);
                break;
            case 'join': {
                const spec = normalizeSpec(msg.room);
                if (spec) this.#joinRoom(client, spec);
                break;
            }
            case 'leave':
                if (client.room) this.#leaveRoom(client, client.room);
                break;
            case 'lock.acquire':
                this.#onLockAcquire(client, msg);
                break;
            case 'lock.release':
                this.#onLockRelease(client, msg);
                break;
            case 'stream.begin':
            case 'stream.state':
            case 'stream.end':
                this.#onStreamRelay(client, msg);
                break;
            case 'stop':
                this.#onStop(client, msg);
                break;
            case 'notify.entity':
                this.#onEntityNotice(client, msg);
                break;
            case 'settings.live':
                if (msg.values && typeof msg.values === 'object') {
                    this.#broadcastUser(client.handle, { t: 'settings.live', values: msg.values, from: client.tabId }, client);
                }
                break;
            case 'postprocess.done':
                this.#clearMarker(client.handle, String(msg.room || ''));
                break;
            case 'task.failed':
                this.#onTaskFailed(client, msg);
                break;
            case 'label':
                client.label = String(msg.label || '').slice(0, 80);
                if (client.room) this.#broadcastPresence(client.room);
                break;
            default:
                break;
        }
    }

    #onLockAcquire(client, msg) {
        const spec = normalizeSpec(msg.room);
        const reqId = msg.reqId;
        if (!spec) {
            this.#send(client, { t: 'lock.denied', reqId, reason: 'bad-room' });
            return;
        }
        const room = this.getRoom(client.handle, spec, client.dirs);
        const decide = () => {
            const existing = room.op;
            if (existing) {
                if (existing.owner === client && !existing.orphaned && !existing.pendingCommit) {
                    existing.depth = (existing.depth || 1) + 1;
                    this.#send(client, { t: 'lock.granted', reqId, opId: existing.opId, reentrant: true });
                } else {
                    this.#send(client, { t: 'lock.denied', reqId, reason: 'busy', op: this.#opInfo(existing) });
                }
                return;
            }
            if (this.clients.get(client.tabId) !== client) return; // closed while waiting
            const op = this.#createOp(room, client, msg);
            this.#send(client, { t: 'lock.granted', reqId, opId: op.opId, rev: room.rev });
        };
        // Saves already being written for this chat finish first. Otherwise the new message would be saved on
        // top of a version that is just being replaced, and be refused as out of date.
        if (room.busy) this.#enqueue(room, decide);
        else decide();
    }

    #createOp(room, client, msg) {
        const kind = OP_KINDS.has(msg.kind) ? msg.kind : 'generate';
        const policy = OWNER_POLICIES.has(msg.policy) ? msg.policy : 'continue';
        const maxMinutes = Number(msg.maxMinutes);
        const op = {
            opId: randomUUID(),
            /** The commit task this operation gets if its tab goes away (also names its journal). */
            taskId: randomUUID(),
            room,
            owner: client,
            kind,
            genType: String(msg.genType || ''),
            policy,
            maxMs: Number.isFinite(maxMinutes) && maxMinutes > 0 ? maxMinutes * 60_000 : DEFAULT_MAX_DURATION_MS,
            startedAt: now(),
            stream: null,
            /** Id of the last stream whose reply is known to be in the saved chat. */
            savedStream: null,
            /** Where the reply goes, as the tab announced it before asking for it (op.target). */
            target: null,
            orphaned: false,
            pendingCommit: false,
            releaseRequested: false,
            live: null,
            stopRequestedAt: 0,
            task: null,
            leaseTimer: null,
            depth: 1,
        };
        room.op = op;
        this.ops.set(op.opId, op);
        this.#broadcastRoom(room, { t: 'room.busy', room: room.local, op: this.#opInfo(op) }, client);
        return op;
    }

    /**
     * Where the coming reply belongs: its position, and whether it is a new message, a swipe or a continue. Known
     * before the first word arrives, so a reply whose tab closes that early still lands in the right place.
     */
    #setTarget(op, target) {
        if (!target || typeof target !== 'object' || !Number.isInteger(target.messageId) || target.messageId < 0) return;
        op.target = { messageId: target.messageId, message: null, type: String(target.type || '') };
        op.base = null;
        op.live = null; // belongs to the previous reply of this operation (group members, auto-continue)
    }

    #onOpTarget(client, msg) {
        const op = this.ops.get(String(msg.opId || ''));
        if (op && op.owner === client && !op.orphaned && !(op.stream && !op.stream.done)) this.#setTarget(op, msg.target);
    }

    /** Remembers what the chat looked like where the reply goes, to tell later whether the chat moved on. */
    #baseOf(op) {
        if (op.base) return op.base;
        const at = op.live?.messageId ?? op.target?.messageId;
        const cache = op.room.cache;
        if (!cache || !Number.isInteger(at)) return null;
        op.base = { count: Math.max(cache.length - 1, 0), line: cache[at + 1] ?? null };
        return op.base;
    }

    /** True if this operation received (part of) a reply that isn't in the saved chat yet. */
    #replyUnsaved(op) {
        const stream = op.stream;
        return !!(stream && stream.status >= 200 && stream.status < 300 && (stream.bytes > 0 || stream.truncated)
            && op.savedStream !== stream.id && op.kind !== 'impersonate');
    }

    /** Called when the owner's save of the chat went through: is the finished reply in it? */
    #noteReplySaved(op, lines) {
        const at = op.live?.messageId ?? op.target?.messageId ?? lines.length - 2;
        const line = lines[Math.min(at, lines.length - 2) + 1];
        if (!line || (op.base && op.base.line === line)) return;
        try { if (JSON.parse(line)?.is_user) return; } catch { return; }
        op.savedStream = op.stream.id;
        this.#dropJournal(op);
    }

    #onLockRelease(client, msg) {
        const op = this.ops.get(String(msg.opId || ''));
        if (!op || op.owner !== client) return;
        if (op.orphaned || op.pendingCommit) return;
        op.depth = Math.max((op.depth || 1) - 1, 0);
        if (op.depth > 0 && !msg.force) return;
        if (op.stream && !op.stream.done) {
            op.releaseRequested = true;
            return;
        }
        this.#releaseOp(op, 'released');
    }

    #releaseOp(op, reason) {
        clearTimeout(op.leaseTimer);
        if (op.stream) clearTimeout(op.stream.maxTimer);
        this.#dropJournal(op);
        this.ops.delete(op.opId);
        const room = op.room;
        if (room.op === op) {
            room.op = null;
            this.#broadcastRoom(room, { t: 'room.idle', room: room.local, opId: op.opId, reason });
        }
        log.debug(`op ${op.opId} released (${reason})`);
    }

    #onOwnerGone(op) {
        if (op.orphaned || op.pendingCommit) {
            op.owner = null;
            return;
        }
        if (op.stream && !op.stream.done) {
            // Its live connection is gone, but the reply itself is still being delivered to the page: the page is
            // alive (busy, or on a bad connection) and will save the reply. If that ends too, the reply is taken over.
            if (!op.stream.ownerGone && !op.owner?.left) return;
            this.#orphanOp(op, 'owner-gone');
            return;
        }
        if (this.#replyUnsaved(op)) {
            // The reply had finished, but its tab closed before saving it.
            this.#orphanOp(op, 'owner-gone-unsaved');
            return;
        }
        if (op.stream || op.owner?.left) {
            this.#releaseOp(op, 'owner-gone');
            return;
        }
        // Nothing in flight: give a short lease in case a request is about to arrive, then release.
        clearTimeout(op.leaseTimer);
        op.leaseTimer = setTimeout(() => {
            if (this.ops.get(op.opId) === op && !op.stream && !op.pendingCommit) this.#releaseOp(op, 'owner-gone');
        }, IDLE_LOCK_LEASE_MS);
        op.owner = null;
    }

    #onStreamRelay(client, msg) {
        const op = this.ops.get(String(msg.opId || ''));
        if (!op || op.owner !== client) return;
        const room = op.room;
        if (msg.t === 'stream.begin') {
            op.live = {
                streamKey: String(msg.streamKey || ''),
                messageId: Number(msg.messageId),
                message: msg.message ?? null,
                mes: msg.message?.mes ?? '',
                reasoning: '',
                seq: 0,
                type: String(msg.type || ''),
            };
            op.base = null;
            this.#baseOf(op);
            if (op.stream) op.stream.journalInfo = false;
        } else if (msg.t === 'stream.state' && op.live) {
            op.live.mes = String(msg.mes ?? '');
            op.live.reasoning = String(msg.reasoning ?? '');
            op.live.seq = Number(msg.seq) || 0;
        } else if (msg.t === 'stream.end') {
            if (op.live) op.live.ended = true;
        }
        this.#broadcastRoom(room, { ...msg, room: room.local }, client);
    }

    #onStop(client, msg) {
        const op = this.ops.get(String(msg.opId || '')) ?? client.room?.op;
        if (!op || op.room.handle !== client.handle) return;
        op.stopRequestedAt = now();
        const stream = op.stream && !op.stream.done ? op.stream : null;

        if (op.owner === client) {
            // The owner pressed Stop; its HTTP response is about to close.
            if (stream && stream.ownerGone) this.#abortStream(stream, 'stop');
            return;
        }

        this.#broadcastRoom(op.room, { t: 'room.stopping', room: op.room.local, opId: op.opId, by: client.tabId });
        if (op.owner && isOpen(op.owner.ws) && !op.orphaned) {
            this.#send(op.owner, { t: 'stop.request', opId: op.opId, by: client.tabId });
            if (stream) {
                setTimeout(() => {
                    if (!stream.done) this.#abortStream(stream, 'stop-timeout');
                }, 3000);
            }
        } else if (stream) {
            this.#abortStream(stream, 'stop');
        }
    }

    /** POST /stop — Stop pressed in a tab whose live connection is down at that moment. */
    handleStopRequest(req, res) {
        const op = this.ops.get(String(req.body?.opId || ''));
        if (!op || op.room.handle !== req.user.profile.handle) return res.sendStatus(404);
        op.stopRequestedAt = now();
        if (op.stream && !op.stream.done && (op.stream.ownerGone || op.orphaned)) this.#abortStream(op.stream, 'stop');
        return res.sendStatus(204);
    }

    #onEntityNotice(client, msg) {
        const kind = String(msg.kind || '').slice(0, 64);
        const action = String(msg.action || '').slice(0, 32);
        if (!kind || !action) return;
        if (this.recentNotices.size < 200 || this.recentNotices.has(kind)) this.recentNotices.set(kind, now());
        const notice = {
            t: 'entity.changed',
            kind,
            action,
            id: msg.id ?? null,
            newId: msg.newId ?? null,
            payload: msg.payload ?? null,
            from: client.tabId,
        };

        // Rename / delete of a chat: drop server state for the old room.
        if ((kind === 'chat' || kind === 'groupChat') && (action === 'renamed' || action === 'deleted')) {
            const spec = normalizeSpec(msg.payload?.room);
            if (spec) {
                const room = this.findRoomByLocal(client.handle, specKey(spec));
                if (room && !room.op) {
                    room.cache = null;
                    if (room.members.size === 0) this.rooms.delete(room.key);
                }
            }
        }
        this.#broadcastUser(client.handle, notice, client);
    }

    // ------------------------------------------------------------------ generation proxy

    /** True if a core-route response is SillyTavern's "not on the whitelist" page (the plugin's own calls are refused). */
    #isWhitelistRefusal(status, contentType, text) {
        return status === 403 && /text\/html/i.test(contentType || '') && /whitelist/i.test(text || '');
    }

    /** A block is remembered for five minutes, then tried again (the whitelist may have been fixed). */
    #loopbackIsBlocked() {
        if (this.loopbackBlocked && now() - this.loopbackBlockedAt > 5 * 60_000) this.loopbackBlocked = false;
        return this.loopbackBlocked;
    }

    #markLoopbackBlocked() {
        this.loopbackBlockedAt = now();
        if (this.loopbackBlocked) return;
        this.loopbackBlocked = true;
        log.warn('SillyTavern refused the plugin\'s internal request (IP whitelist). Add 127.0.0.1 and ::1 to the whitelist in config.yaml. Until then saves and generations bypass Live Tab Sync.');
    }

    /**
     * POST /proxy/generate
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     */
    async handleGenerate(req, res) {
        const target = String(req.get('x-lts-target') || '');
        if (!GENERATE_TARGETS.has(target)) {
            return res.status(400).json({ error: 'lts-bad-target' });
        }
        if (this.#loopbackIsBlocked()) return res.status(503).json({ error: 'lts-loopback-blocked' });
        let op = this.ops.get(String(req.get('x-lts-op') || ''));
        const tabId = String(req.get('x-lts-tab') || '');
        const handle = req.user.profile.handle;
        if (!op && req.get('x-lts-lock')) op = await this.#implicitOp(req, handle, tabId);
        if (!op || op.room.handle !== handle || op.owner?.tabId !== tabId || op.orphaned || op.pendingCommit) {
            return res.status(409).json({ error: 'lts-busy' });
        }
        if (op.stream && !op.stream.done) {
            return res.status(409).json({ error: 'lts-busy', detail: 'stream already running' });
        }

        let meta = {};
        try {
            meta = JSON.parse(decodeURIComponent(String(req.get('x-lts-meta') || '')) || '{}');
        } catch { /* ignore */ }
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) meta = {};

        const origin = captureOrigin(req);
        const stream = {
            id: randomUUID(),
            op,
            handle,
            target,
            meta,
            chunks: [],
            bytes: 0,
            /** For each buffered chunk: the byte offset where it ends and when it arrived (for thinking times). */
            chunkEnds: [],
            chunkTimes: [],
            /** Called once the backend has answered (or never will). */
            answered: [],
            /** Received but not yet written to the journal. */
            journalQueue: [],
            journalTimer: null,
            truncated: false,
            done: false,
            endReason: null,
            status: 0,
            contentType: '',
            ownerRes: res,
            ownerGone: false,
            listeners: new Set(),
            loopback: null,
            maxTimer: null,
            createdAt: now(),
        };
        op.stream = stream;
        op.origin = origin;
        op.meta = meta;
        this.streams.set(stream.id, stream);
        this.#baseOf(op);

        res.on('close', () => {
            if (!res.writableEnded) this.#onOwnerResponseClosed(op, stream);
        });

        const body = JSON.stringify(req.body ?? {});
        const lb = loopbackPost(origin, target, body);
        stream.loopback = lb;
        stream.maxTimer = setTimeout(() => {
            if (!stream.done) {
                log.info('Max generation duration reached; stopping.');
                this.#abortStream(stream, 'max-duration');
            }
        }, op.maxMs);

        let upstream;
        try {
            upstream = await lb.response;
        } catch (error) {
            log.warn('Loopback generate failed:', error.message);
            if (!res.headersSent && !stream.ownerGone) res.status(502).json({ error: 'lts-loopback', detail: error.message });
            this.#finishStream(stream, 'error');
            return;
        }
        stream.upstream = upstream;
        stream.status = upstream.statusCode ?? 0;
        stream.contentType = String(upstream.headers['content-type'] || '');
        for (const fn of stream.answered.splice(0)) fn();

        if (stream.status === 403 && /text\/html/i.test(stream.contentType)) {
            // Small HTML refusal pages are read whole so a whitelist block can be told apart from other errors.
            const text = await readBody(upstream);
            if (this.#isWhitelistRefusal(stream.status, stream.contentType, text)) {
                this.#markLoopbackBlocked();
                if (!res.headersSent && !stream.ownerGone) res.status(503).json({ error: 'lts-loopback-blocked' });
            } else if (!res.headersSent && !stream.ownerGone) {
                res.status(stream.status);
                copyHeaders(upstream, res);
                res.end(text);
            }
            this.#finishStream(stream, 'error');
            return;
        }

        if (stream.done) {
            // Aborted while waiting for headers.
            upstream.destroy();
            return;
        }

        if (!stream.ownerGone) {
            res.status(stream.status);
            copyHeaders(upstream, res);
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('X-LTS-Stream', stream.id);
            res.setHeader('X-LTS-Op', op.opId);
            res.flushHeaders?.();
        }

        upstream.on('data', (chunk) => {
            this.#pushChunk(stream, chunk);
            if (!stream.ownerGone && !res.writableEnded) res.write(chunk);
        });
        upstream.on('end', () => this.#finishStream(stream, 'end'));
        upstream.on('aborted', () => this.#finishStream(stream, 'aborted'));
        upstream.on('error', () => this.#finishStream(stream, 'error'));
        upstream.on('close', () => this.#finishStream(stream, stream.endReason ?? 'closed'));
    }

    /**
     * A generation whose lock request got lost or came too late (very slow server, connection just dropped):
     * the request itself carries what the lock request would have, so the reply is still synced and protected.
     */
    async #implicitOp(req, handle, tabId) {
        let lock = null;
        try { lock = JSON.parse(decodeURIComponent(String(req.get('x-lts-lock')))); } catch { /* ignore */ }
        const spec = normalizeSpec(lock?.room);
        if (!spec || !tabId) return null;
        const room = this.getRoom(handle, spec, req.user.directories);
        const known = this.clients.get(tabId);
        if (known && known.handle !== handle) return null;
        return await this.#enqueue(room, () => {
            const existing = room.op;
            if (existing) return existing.owner?.tabId === tabId && !existing.orphaned && !existing.pendingCommit ? existing : null;
            // A tab that isn't connected right now is remembered by its id, and recognised when it reconnects.
            const owner = known ?? { tabId, instance: String(lock.instance || ''), handle, dirs: req.user.directories, ws: null, room: null, lastActiveAt: now(), label: '' };
            const op = this.#createOp(room, owner, lock);
            this.#setTarget(op, lock.target);
            return op;
        });
    }

    #journal(stream, chunk) {
        const op = stream.op;
        if (stream.status < 200 || stream.status >= 300) return;
        stream.journalQueue.push(chunk);
        if (stream.journalTimer) return;
        stream.journalTimer = setTimeout(() => this.#flushJournal(op, stream), JOURNAL_MS);
        stream.journalTimer.unref?.();
    }

    async #flushJournal(op, stream) {
        stream.journalTimer = null;
        if (op.journalDropped === stream.id || op.savedStream === stream.id || this.closing) return;
        if (stream.journalWriting) {
            stream.journalTimer = setTimeout(() => this.#flushJournal(op, stream), JOURNAL_MS);
            return;
        }
        stream.journalWriting = true;
        try {
            if (op.journalStream !== stream.id) {
                // A new reply in the same operation (the next group member, auto-continue) starts a new journal.
                this.store.deleteJournal(op.room.handle, op.taskId);
                op.journalStream = stream.id;
                stream.journalInfo = false;
            }
            if (!stream.journalInfo) {
                stream.journalInfo = true;
                this.store.saveJournalInfo(this.#plainTask(op, stream));
            }
            const data = Buffer.concat(stream.journalQueue.splice(0));
            if (data.length) await this.store.appendJournal(op.room.handle, op.taskId, data);
        } finally {
            stream.journalWriting = false;
            // Saved while this was being written: nothing to keep.
            if (op.journalDropped === stream.id) this.store.deleteJournal(op.room.handle, op.taskId);
        }
    }

    #dropJournal(op) {
        const stream = op.stream;
        if (!stream || op.journalDropped === stream.id) return;
        op.journalDropped = stream.id;
        clearTimeout(stream.journalTimer);
        stream.journalQueue.length = 0;
        if (op.journalStream) this.store.deleteJournal(op.room.handle, op.taskId);
    }

    #pushChunk(stream, chunk) {
        if (stream.bytes + chunk.length <= STREAM_BUFFER_CAP) {
            stream.chunks.push(chunk);
            stream.bytes += chunk.length;
            stream.chunkEnds.push(stream.bytes);
            stream.chunkTimes.push(now());
            this.#journal(stream, chunk);
        } else {
            stream.truncated = true;
        }
        for (const listener of stream.listeners) {
            try { listener.write(chunk); } catch { /* ignore */ }
        }
    }

    #onOwnerResponseClosed(op, stream) {
        if (stream.done) return;
        stream.ownerGone = true;
        log.debug(`owner response closed for op ${op.opId}`);
        if (op.stopRequestedAt && now() - op.stopRequestedAt < 10_000) {
            this.#abortStream(stream, 'stop');
            return;
        }
        setTimeout(() => {
            if (op.stopRequestedAt && now() - op.stopRequestedAt < 10_000) {
                if (!stream.done) this.#abortStream(stream, 'stop');
                return;
            }
            if (op.orphaned) return;
            this.#orphanOp(op, 'owner-closed');
        }, STOP_GRACE_MS);
    }

    #abortStream(stream, reason) {
        if (stream.done) return;
        stream.endReason = reason;
        try { stream.loopback?.request?.destroy(); } catch { /* ignore */ }
        try { stream.upstream?.destroy(); } catch { /* ignore */ }
        this.#finishStream(stream, reason);
    }

    #finishStream(stream, reason) {
        if (stream.done) return;
        stream.done = true;
        stream.endReason = stream.endReason ?? reason;
        for (const fn of stream.answered.splice(0)) fn();
        clearTimeout(stream.maxTimer);
        if (!stream.ownerGone && !stream.ownerRes.writableEnded) {
            try { stream.ownerRes.end(); } catch { /* ignore */ }
        }
        for (const listener of stream.listeners) {
            try { listener.end(); } catch { /* ignore */ }
        }
        stream.listeners.clear();
        setTimeout(() => {
            if (this.streams.get(stream.id) === stream && !this.#streamNeeded(stream)) this.streams.delete(stream.id);
        }, STREAM_RETENTION_MS).unref?.();

        const op = stream.op;
        log.debug(`stream ${stream.id} finished (${stream.endReason})`);
        if (op.stream !== stream) return;
        if (op.orphaned) {
            this.#onOrphanStreamDone(op);
        } else if (op.releaseRequested) {
            this.#releaseOp(op, 'released');
        } else if (!op.owner) {
            // Owner vanished without the stream being orphaned (e.g. WebSocket dropped first).
            this.#orphanOp(op, 'owner-gone');
        } else if (!isOpen(op.owner.ws)) {
            // The page got the whole reply but isn't connected. Give it time to save it, then take over.
            op.leaseTimer = setTimeout(() => {
                if (this.ops.get(op.opId) === op && op.owner && !isOpen(op.owner.ws) && !this.clients.has(op.owner.tabId)) this.#onOwnerGone(op);
            }, CLIENT_GRACE_MS + IDLE_LOCK_LEASE_MS);
        }
    }

    #streamNeeded(stream) {
        for (const task of this.tasks.values()) {
            if (task.streamId === stream.id) return true;
        }
        return false;
    }

    #orphanOp(op, reason) {
        if (op.orphaned || this.ops.get(op.opId) !== op) return;
        op.orphaned = true;
        const previousOwner = op.owner;
        op.previousOwner = previousOwner;
        op.owner = null;
        log.info(`Generation continues without its tab (${reason}); policy: ${op.policy}.`);
        this.#broadcastRoom(op.room, { t: 'room.orphaned', room: op.room.local, opId: op.opId, reason, policy: op.policy });

        if (op.policy === 'owner-leaves' && op.stream && !op.stream.done) {
            // Ends the stream; the partial result is committed through #onOrphanStreamDone.
            this.#abortStream(op.stream, 'policy-owner-leaves');
            return;
        }
        if (op.stream?.done) {
            this.#onOrphanStreamDone(op);
            return;
        }

        const candidates = [...op.room.members]
            .filter(c => c !== previousOwner && isOpen(c.ws))
            .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
        if (candidates.length) {
            this.#adopt(op, candidates[0]);
        }
        this.#checkRoomEmpty(op.room);
    }

    /** Hands an orphaned operation to a tab, which parses the stream (live) and commits the result. */
    #adopt(op, client) {
        op.owner = client;
        const task = this.#ensureTask(op);
        this.#send(client, { t: 'op.adopt', room: op.room.local, op: this.#opInfo(op) });
        this.#claimTask(task, client, true);
    }

    /** The commit task of an operation as plain data (also what its journal holds). */
    #plainTask(op, stream = op.stream) {
        const begin = op.live ? { messageId: op.live.messageId, message: op.live.message, type: op.live.type } : op.target;
        return {
            taskId: op.taskId,
            opId: op.opId,
            handle: op.room.handle,
            spec: op.room.spec,
            room: op.room.local,
            streamId: stream?.id ?? null,
            meta: op.meta ?? {},
            genType: op.genType,
            begin,
            base: this.#baseOf(op),
            contentType: stream?.contentType ?? '',
            status: stream?.status ?? 200,
            createdAt: now(),
            claimedBy: null,
            claimedAt: 0,
        };
    }

    #ensureTask(op) {
        if (op.task) return op.task;
        op.task = this.#plainTask(op);
        this.tasks.set(op.task.taskId, op.task);
        log.debug(`commit task created for ${op.room.local} (genType=${op.genType || '-'})`);
        return op.task;
    }

    /** Writes a task with everything received so far to disk. */
    #persistTask(task, stream) {
        const { claimTimer: _timer, ...plain } = task; // a timer object can't be written to disk
        const raw = stream ? Buffer.concat(stream.chunks).toString('utf8') : task.raw;
        if (typeof raw !== 'string') return;
        this.store.saveTask({ ...plain, claimedBy: null, raw, contentType: stream?.contentType ?? task.contentType, status: stream?.status ?? task.status });
        if (stream) this.#dropJournal(stream.op);
        this.store.deleteJournal(task.handle, task.taskId);
    }

    #onOrphanStreamDone(op) {
        if (op.pendingCommit) return;
        op.pendingCommit = true;
        const stream = op.stream;
        if (!stream || stream.status < 200 || stream.status >= 300 || (stream.bytes === 0 && !stream.truncated)) {
            log.info('Orphaned generation produced no usable output; discarding.');
            this.#dropTask(op.task);
            this.#releaseOp(op, 'orphan-empty');
            return;
        }
        const task = this.#ensureTask(op);
        if (!task.claimedBy || !this.clients.get(task.claimedBy)) {
            task.claimedBy = null;
            this.#assignTask(task);
        }
        if (!task.claimedBy) {
            // Nobody connected: persist so the next tab of this user can commit it, even after a restart.
            this.#persistTask(task, stream);
            log.info('No tabs connected; generation saved for commit when a tab reconnects.');
        }
    }

    #assignPendingTasks(handle) {
        for (const task of this.tasks.values()) {
            if (task.handle === handle && !task.claimedBy) this.#assignTask(task);
        }
    }

    /** Hands a task to a tab; if none is available and the reply is complete, keeps it on disk for later. */
    #assignOrPersist(task) {
        this.#assignTask(task);
        if (task.claimedBy) return;
        const stream = task.streamId ? this.streams.get(task.streamId) : null;
        const op = this.ops.get(task.opId);
        if (!stream || !stream.done || !op?.pendingCommit) return;
        if (stream.status < 200 || stream.status >= 300 || (stream.bytes === 0 && !stream.truncated)) return;
        this.#persistTask(task, stream);
        log.info('No tabs connected; generation saved for commit when a tab reconnects.');
    }

    #assignTask(task) {
        const user = this.users.get(task.handle);
        if (!user) return;
        const op = this.ops.get(task.opId);
        if (op && op.stream && !op.stream.done && !op.owner) {
            // Still streaming without an adopter; only room members adopt live streams.
            const member = [...op.room.members].filter(c => isOpen(c.ws)).sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];
            if (member) this.#adopt(op, member);
            return;
        }
        const room = this.findRoomByLocal(task.handle, task.room);
        const members = room ? [...room.members].filter(c => isOpen(c.ws)) : [];
        const others = [...user.clients].filter(c => isOpen(c.ws));
        const pick = (members.length ? members : others).sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0];
        if (!pick) return;
        if (op) op.owner = pick;
        this.#claimTask(task, pick, false);
    }

    #claimTask(task, client, relay) {
        task.claimedBy = client.tabId;
        task.claimedAt = now();
        const stream = task.streamId ? this.streams.get(task.streamId) : null;
        this.#send(client, {
            t: 'task.parse',
            taskId: task.taskId,
            opId: task.opId,
            room: task.spec,
            roomLocal: task.room,
            streamId: task.streamId,
            meta: task.meta,
            genType: task.genType ?? '',
            begin: task.begin,
            relay,
            live: !!(stream && !stream.done),
            // How long ago the reply was requested, so the tab can time the thinking like SillyTavern does.
            streamAgeMs: stream ? Math.max(0, now() - stream.createdAt) : null,
        });
        clearTimeout(task.claimTimer);
        task.claimTimer = setTimeout(() => {
            if (this.tasks.get(task.taskId) === task && task.claimedBy === client.tabId) {
                const s = task.streamId ? this.streams.get(task.streamId) : null;
                if (s && !s.done) return; // still streaming; the claim stays valid
                log.warn('Commit task claim timed out; reassigning.');
                task.claimedBy = null;
                this.#assignOrPersist(task);
            }
        }, TASK_CLAIM_TIMEOUT_MS);
        task.claimTimer.unref?.();
    }

    #onTaskFailed(client, msg) {
        const task = this.tasks.get(String(msg.taskId || ''));
        if (!task || task.claimedBy !== client.tabId) return;
        log.warn('A tab failed to parse an orphaned generation:', msg.error);
        task.failures = (task.failures || 0) + 1;
        task.claimedBy = null;
        if (task.failures >= 3) {
            this.#dropTask(task);
            const op = this.ops.get(task.opId);
            if (op) this.#releaseOp(op, 'commit-failed');
            return;
        }
        this.#assignOrPersist(task);
    }

    #dropTask(task) {
        if (!task) return;
        clearTimeout(task.claimTimer);
        this.tasks.delete(task.taskId);
        this.store.deleteTask(task.handle, task.taskId);
        this.store.deleteJournal(task.handle, task.taskId);
    }

    /**
     * GET /stream/:id — replays the raw upstream bytes and follows the live stream.
     */
    async handleStreamReplay(req, res) {
        const id = String(req.params.id || '');
        const handle = req.user.profile.handle;
        const stream = this.streams.get(id);
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        if (stream) {
            if (stream.handle !== handle) return res.sendStatus(404);
            // Not streamed, or a model that thinks before it answers: nothing has come back yet. Wait for it, as the
            // tab that asked would have.
            if (!stream.status && !stream.done) await new Promise(resolve => { stream.answered.push(resolve); res.on('close', resolve); });
            if (res.destroyed) return;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.setHeader('X-LTS-Status', String(stream.status));
            res.setHeader('X-LTS-Content-Type', stream.contentType || '');
            res.setHeader('X-LTS-Truncated', stream.truncated ? '1' : '0');
            res.status(200);
            res.flushHeaders?.();
            for (const chunk of stream.chunks) res.write(chunk);
            if (stream.done) return res.end();
            stream.listeners.add(res);
            res.on('close', () => stream.listeners.delete(res));
            return;
        }
        const task = [...this.tasks.values()].find(t => t.streamId === id && t.handle === handle);
        if (task && typeof task.raw === 'string') {
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.setHeader('X-LTS-Status', String(task.status ?? 200));
            res.setHeader('X-LTS-Content-Type', task.contentType || '');
            return res.status(200).end(task.raw);
        }
        return res.sendStatus(404);
    }

    /**
     * POST /commit — a tab returns the parsed result of an orphaned generation.
     */
    async handleCommit(req, res) {
        const handle = req.user.profile.handle;
        const { taskId, mes, reasoning, tabId, contentStartByte, thinkingMs } = req.body ?? {};
        const task = this.tasks.get(String(taskId || ''));
        if (!task || task.handle !== handle) return res.status(404).json({ error: 'lts-no-task' });
        const op = this.ops.get(task.opId);
        const spec = normalizeSpec(task.spec);
        const room = op?.room ?? (spec ? this.getRoom(handle, spec, req.user.directories) : null);
        if (!room) {
            this.#dropTask(task);
            return res.status(400).json({ error: 'lts-bad-room' });
        }

        const text = String(mes ?? '');
        const reasoningText = String(reasoning ?? '');
        if (!text.trim() && !reasoningText.trim()) {
            this.#dropTask(task);
            if (op) this.#releaseOp(op, 'orphan-empty');
            return res.json({ ok: true, empty: true });
        }

        task.committing = text;
        const result = await this.#enqueue(room, async () => {
            // Another request for the same task (a tab that took over after a timeout) may have finished first.
            if (this.tasks.get(task.taskId) !== task) return { duplicate: true };
            const cache = this.#ensureCache(room);
            const lines = cache.slice();
            const messageCount = lines.length - 1;
            const begin = task.begin;
            if (this.#chatMovedOn(task, lines)) return { movedOn: true };
            let message;
            let index;
            if (begin?.message && Number.isInteger(begin.messageId) && begin.messageId >= 0) {
                message = JSON.parse(JSON.stringify(begin.message));
                index = Math.min(begin.messageId, messageCount);
            } else if (['swipe', 'continue'].includes(begin?.type) && Number.isInteger(begin.messageId) && begin.messageId < messageCount) {
                // The tab went away before the first word arrived: the message this goes into is the saved one.
                index = begin.messageId;
                message = JSON.parse(lines[index + 1]);
                if (begin.type === 'swipe') {
                    if (!Array.isArray(message.swipes) || !message.swipes.length) message.swipes = [message.mes ?? ''];
                    if (!Array.isArray(message.swipe_info)) message.swipe_info = [];
                    message.swipe_info[message.swipe_id ?? 0] ??= { send_date: message.send_date, gen_started: message.gen_started, gen_finished: message.gen_finished, extra: { ...message.extra } };
                    message.swipe_id = message.swipes.length;
                    message.send_date = new Date().toISOString();
                }
            } else {
                message = {
                    name: String(task.meta?.name || 'Assistant'),
                    is_user: false,
                    is_system: false,
                    send_date: new Date().toISOString(),
                    mes: '',
                    extra: {},
                };
                // A regenerated reply takes the place of the old one, which is still in the file.
                index = Number.isInteger(begin?.messageId) ? Math.min(begin.messageId, messageCount) : messageCount;
            }
            const isContinue = (begin?.type || task.meta?.type) === 'continue';
            message.mes = isContinue ? `${message.mes ?? ''}${text}` : text;
            message.extra = { ...(message.extra || {}) };
            if (!isContinue) {
                // A new reply or swipe: thinking (and its time) copied from the swipe being replaced isn't this reply's.
                delete message.extra.reasoning;
                delete message.extra.reasoning_duration;
                delete message.extra.reasoning_type;
                delete message.extra.reasoning_display_text;
            }
            if (reasoningText) {
                message.extra.reasoning = reasoningText;
                const duration = thinkingDuration(task.streamId ? this.streams.get(task.streamId) : null, contentStartByte)
                    ?? (Number.isFinite(Number(thinkingMs)) && Number(thinkingMs) >= 0 && thinkingMs !== null ? Math.round(Number(thinkingMs)) : null);
                if (duration !== null) message.extra.reasoning_duration = duration;
            }
            if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id)) {
                message.swipes[message.swipe_id] = message.mes;
                if (Array.isArray(message.swipe_info)) {
                    message.swipe_info[message.swipe_id] = { send_date: message.send_date, ...message.swipe_info[message.swipe_id], extra: { ...message.extra } };
                    for (let i = 0; i < message.swipes.length; i++) {
                        message.swipes[i] ??= '';
                        message.swipe_info[i] ??= { send_date: message.send_date, extra: {} };
                    }
                }
            }
            message.gen_finished = new Date().toISOString();

            const line = JSON.stringify(message);
            if (index >= messageCount) lines.push(line);
            else lines[index + 1] = line;

            const saveBody = room.spec.type === 'g'
                ? { id: room.spec.id, chat: lines.map(l => JSON.parse(l)) }
                : { avatar_url: room.spec.avatar, file_name: room.spec.file, chat: lines.map(l => JSON.parse(l)) };
            const target = room.spec.type === 'g' ? '/api/chats/group/save' : '/api/chats/save';
            const write = await this.#writeChat(room, lines, captureOrigin(req), target, JSON.stringify(saveBody), null);
            return { write, messageId: Math.min(index, messageCount) };
        });

        if (result.duplicate) return res.json({ ok: true, duplicate: true });
        if (result.movedOn) {
            log.info('A reply left over from before was dropped: its chat has been continued without it.');
            this.#dropTask(task);
            if (op) this.#releaseOp(op, 'moved-on');
            return res.json({ ok: true, empty: true });
        }
        if (result.write.status < 200 || result.write.status >= 300) {
            log.warn('Commit save failed', result.write.status, result.write.text);
            return res.status(502).json({ error: 'lts-commit-failed', status: result.write.status });
        }

        this.#dropTask(task);
        const committer = this.clients.get(String(tabId || ''));
        const committerInRoom = committer && committer.room === room;
        if (!committerInRoom) {
            this.#setMarker(handle, room.local, { messageId: result.messageId, rev: room.rev, createdAt: now(), groupChain: task.genType === 'group' });
        }
        if (op) this.#releaseOp(op, 'committed');
        this.#broadcastRoom(room, { t: 'op.committed', room: room.local, messageId: result.messageId });
        return res.json({ ok: true, rev: room.rev, messageId: result.messageId, postprocess: committerInRoom ? 'self' : 'deferred' });
    }

    /**
     * True if the place this reply belongs to now holds something else, for example because the chat was carried
     * on (with Live Tab Sync off) before a left-over reply could be saved. It must not overwrite that.
     */
    #chatMovedOn(task, lines) {
        const at = task.begin?.messageId;
        const base = task.base;
        if (!base || !Number.isInteger(at)) return false;
        const line = lines[at + 1];
        if (line === undefined || line === base.line) return false;
        // The same reply, saved half-finished by its tab before it went away.
        try {
            const there = JSON.parse(line);
            const ours = task.begin.message;
            if (!there.is_user && ours && there.send_date === ours.send_date && there.name === ours.name) return false;
            if (!there.is_user && at === lines.length - 2 && typeof there.mes === 'string' && lines.length - 1 <= base.count + 1 && sameStart(there.mes, task)) return false;
        } catch { /* unreadable: treat as changed */ }
        return true;
    }

    #loadMarkers(handle) {
        if (!this.markers.has(handle)) {
            const loaded = this.store.loadPostprocess(handle);
            for (const [key, marker] of Object.entries(loaded)) {
                if (now() - (Number(marker?.createdAt) || 0) > PENDING_MAX_AGE_MS) delete loaded[key];
            }
            this.markers.set(handle, loaded);
        }
        return this.markers.get(handle);
    }

    #setMarker(handle, local, marker) {
        const markers = this.#loadMarkers(handle);
        markers[local] = marker;
        this.store.savePostprocess(handle, markers);
    }

    #clearMarker(handle, local) {
        const markers = this.#loadMarkers(handle);
        if (markers[local]) {
            delete markers[local];
            this.store.savePostprocess(handle, markers);
        }
    }

    // ------------------------------------------------------------------ save proxy

    /**
     * POST /proxy/save
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     */
    async handleSave(req, res) {
        const target = String(req.get('x-lts-target') || '');
        if (!SAVE_TARGETS.has(target)) return res.status(400).json({ error: 'lts-bad-target' });
        const body = req.body ?? {};
        const incremental = body.lts_inc === 1;
        let meta;
        if (incremental) {
            meta = body.meta;
            const fp = body.fp;
            if (!meta || typeof meta !== 'object' || Array.isArray(meta) || Object.hasOwn(meta, 'chat') || !Array.isArray(body.ops)
                || !Array.isArray(fp) || fp.length !== 2 || !Number.isSafeInteger(body.count) || body.count < 0) {
                return res.status(400).json({ error: 'lts-inc-bad' });
            }
        } else {
            if (!Array.isArray(body.chat)) return res.status(400).json({ error: 'The request\'s body.chat is not an array.' });
            meta = { ...body, chat: undefined };
        }

        const spec = target === '/api/chats/group/save'
            ? normalizeSpec({ type: 'g', id: meta.id })
            : normalizeSpec({ type: 'c', avatar: meta.avatar_url, file: meta.file_name });
        if (!spec) return res.status(400).json({ error: 'lts-bad-room' });

        const handle = req.user.profile.handle;
        const room = this.getRoom(handle, spec, req.user.directories);
        const tabId = String(req.get('x-lts-tab') || '');
        // A tab that isn't connected right now is still that tab: it keeps its own reply and its own history.
        const tab = this.clients.get(tabId) ?? (tabId ? { tabId, ws: null } : null);
        const baseRevHeader = req.get('x-lts-rev');
        let hint = '';
        try { hint = decodeURIComponent(String(req.get('x-lts-room-hint') || '')); } catch { /* ignore */ }
        // The revision only applies if the tab believes it is saving the room it joined.
        const baseRev = hint === room.local && baseRevHeader !== undefined && baseRevHeader !== '' ? Number(baseRevHeader) : undefined;
        const origin = captureOrigin(req);
        /** The reply this save may contain: its stream had ended when the save was sent. */
        const opAtSave = room.op;
        const replyOf = opAtSave && opAtSave.owner?.tabId === tabId && opAtSave.stream?.done ? opAtSave.stream : null;

        const t0 = performance.now();
        const result = await this.#enqueue(room, async () => {
            const tQueued = performance.now();
            const cache = this.#ensureCache(room);
            const tCache = performance.now();
            let lines;
            let hashes = null;
            if (incremental) {
                const built = this.#applyOps(room, cache, body);
                if (built.error) {
                    log.debug(`incremental save ${room.local} refused: ${built.error}`);
                    return { status: 422, json: { error: 'lts-inc-mismatch', reason: built.error } };
                }
                lines = built.lines;
                hashes = built.hashes;
            } else {
                lines = body.chat.map(m => JSON.stringify(m));
                if (lines.some(line => typeof line !== 'string')) return { status: 400, json: { error: 'lts-bad-chat' } };
            }
            const tLines = performance.now();
            const diff = diffChat(cache, lines);
            log.debug(`save ${room.local}${incremental ? ' (incremental)' : ''}: ${lines.length} lines, queue ${(tQueued - t0).toFixed(0)}ms, cache ${(tCache - tQueued).toFixed(0)}ms, ${incremental ? 'apply' : 'stringify'} ${(tLines - tCache).toFixed(0)}ms, diff ${(performance.now() - tLines).toFixed(0)}ms`);
            if (!diff.noop) {
                const op = room.op;
                if (op && (!tabId || op.owner?.tabId !== tabId || op.orphaned || op.pendingCommit)) {
                    return { status: 409, json: { error: 'lts-busy', op: this.#opInfo(op) } };
                }
                if (baseRev !== undefined && Number.isFinite(baseRev) && this.#isStale(room, baseRev, tab)) {
                    return { status: 409, json: { error: 'lts-stale', rev: room.rev } };
                }
            }
            const tBody = performance.now();
            const rest = JSON.stringify(meta);
            const forward = (rest === '{}' ? '{' : rest.slice(0, -1) + ',') + `"chat":[${lines.join(',')}]}`;
            const tForward = performance.now();
            const write = await this.#writeChat(room, lines, origin, target, forward, tab, diff, hashes);
            if (replyOf && write.status >= 200 && write.status < 300 && opAtSave.stream === replyOf) this.#noteReplySaved(opAtSave, lines);
            log.debug(`save ${room.local}: build body ${(tForward - tBody).toFixed(0)}ms, upstream+broadcast ${(performance.now() - tForward).toFixed(0)}ms`);
            return { status: write.status, text: write.text, headers: write.headers };
        });

        res.setHeader('X-LTS-Rev', String(room.rev));
        res.setHeader('X-LTS-Room', encodeURIComponent(room.local));
        if (room.fileSize !== undefined && room.fileSize !== null) res.setHeader('X-LTS-Size', String(room.fileSize));
        if (result.json) return res.status(result.status).json(result.json);
        if (result.headers?.['content-type']) res.setHeader('Content-Type', result.headers['content-type']);
        return res.status(result.status).send(result.text);
    }

    /**
     * Rebuilds a chat from an incremental save: keep runs of cached lines (checked by fingerprint), drop lines,
     * add new ones. The result must match the tab's fingerprint of the whole chat, or nothing is saved.
     * @returns {{ lines: string[], hashes: { ha: number[], hb: number[] } } | { error: string }}
     */
    #applyOps(room, cache, body) {
        const { ha, hb } = this.#hashesFor(room, cache);
        const lines = [];
        const na = [];
        const nb = [];
        let i = 0;
        for (const op of body.ops) {
            if (!Array.isArray(op)) return { error: 'bad-op' };
            const kind = op[0];
            if (kind === 'k' || kind === 'd') {
                const n = op[1];
                if (!Number.isSafeInteger(n) || n < 1 || i + n > cache.length) return { error: `${kind}-range` };
                if (kind === 'k') {
                    const [a, b] = runFingerprint(ha, hb, i, i + n);
                    if (a !== op[2] || b !== op[3]) return { error: 'keep-fingerprint' };
                    for (let j = i; j < i + n; j++) {
                        lines.push(cache[j]);
                        na.push(ha[j]);
                        nb.push(hb[j]);
                    }
                }
                i += n;
            } else if (kind === 'a') {
                for (let j = 1; j < op.length; j++) {
                    const line = JSON.stringify(op[j]);
                    if (typeof line !== 'string') return { error: 'bad-line' };
                    hashLineInto(line, na, nb, lines.length);
                    lines.push(line);
                }
            } else {
                return { error: 'bad-op' };
            }
        }
        if (i !== cache.length) return { error: 'incomplete' };
        if (lines.length !== body.count) return { error: 'count' };
        const [fa, fb] = runFingerprint(na, nb, 0, lines.length);
        if (fa !== body.fp[0] || fb !== body.fp[1]) return { error: 'final-fingerprint' };
        return { lines, hashes: { ha: na, hb: nb } };
    }

    /**
     * A save is stale if anything other than this same tab changed the chat after the revision the tab last saw.
     * A tab's own overlapping saves (SillyTavern often saves twice in quick succession) are never stale.
     */
    #isStale(room, baseRev, tab) {
        if (baseRev >= room.rev) return false;
        const log = room.revLog ?? [];
        if (!log.length || log[0].rev > baseRev + 1) return true;
        return log.some(entry => entry.rev > baseRev && (entry.tab === null || entry.tab !== tab?.tabId));
    }

    #recordRev(room, tabId) {
        room.revLog = room.revLog ?? [];
        room.revLog.push({ rev: room.rev, tab: tabId });
        if (room.revLog.length > 200) room.revLog.splice(0, room.revLog.length - 200);
    }

    /**
     * Forwards a chat save to the core route and, on success, broadcasts the change.
     * Must run inside the room queue.
     */
    async #writeChat(room, lines, origin, target, body, originClient, precomputedDiff = null, hashes = null) {
        if (this.#loopbackIsBlocked()) {
            return { status: 503, text: JSON.stringify({ error: 'lts-loopback-blocked' }), headers: { 'content-type': 'application/json' } };
        }
        const diff = precomputedDiff ?? diffChat(this.#ensureCache(room), lines);
        let upstream;
        try {
            upstream = await loopbackPost(origin, target, body).response;
        } catch (error) {
            log.warn('Loopback save failed:', error.message);
            return { status: 502, text: JSON.stringify({ error: 'lts-loopback', detail: error.message }), headers: { 'content-type': 'application/json' } };
        }
        const text = await readBody(upstream);
        const status = upstream.statusCode ?? 500;
        if (this.#isWhitelistRefusal(status, String(upstream.headers['content-type'] || ''), text)) {
            this.#markLoopbackBlocked();
            return { status: 503, text: JSON.stringify({ error: 'lts-loopback-blocked' }), headers: { 'content-type': 'application/json' } };
        }
        if (status >= 200 && status < 300) {
            const old = room.hashes?.for === room.cache ? room.hashes : null;
            room.hashes = hashes ? { for: lines, ...hashes } : old ? spliceHashes(old, lines, diff) : null;
            room.cache = lines;
            room.ownFileKey = fileKey(room.filePath);
            this.#fileSize(room, true);
            if (!diff.noop) {
                room.rev++;
                this.#recordRev(room, originClient?.tabId ?? null);
                this.#broadcastPatch(room, lines, diff, originClient);
                this.#broadcastUser(room.handle, {
                    t: 'chatlist.changed',
                    room: room.spec,
                    count: Math.max(lines.length - 1, 0),
                    info: chatListInfo(lines, room.filePath),
                }, originClient);
            }
        }
        return { status, text, headers: upstream.headers };
    }

    #broadcastPatch(room, lines, diff, originClient) {
        const size = diffSize(diff, lines[0] ?? '');
        if (size > PATCH_MAX_BYTES || diff.insert.length > PATCH_MAX_ITEMS || diff.deleteCount > PATCH_MAX_ITEMS) {
            this.#broadcastRoom(room, { t: 'chat.reload', room: room.local, rev: room.rev, reason: 'large-change' }, originClient);
            this.#clearLocks(room);
            return;
        }
        this.#broadcastRoom(room, {
            t: 'chat.patch',
            room: room.local,
            rev: room.rev,
            header: diff.header ? lines[0] : null,
            start: diff.start,
            deleteCount: diff.deleteCount,
            items: diff.insert,
            size: room.fileSize ?? null,
        }, originClient);
        this.#adjustLocks(room, diff);
    }

    // ------------------------------------------------------------------ watcher hooks

    /** Called by the watcher when a chat file changed on disk. */
    onChatFileChanged(handle, spec) {
        const room = this.findRoomByLocal(handle, specKey(spec));
        if (!room) {
            let info = null;
            try {
                const filePath = chatFilePath(spec, this.#dirsFor(handle));
                info = filePath ? chatListInfo(readChatLines(filePath), filePath) : null;
            } catch { /* unknown user folders or bad name: send no preview */ }
            this.#broadcastUser(handle, { t: 'chatlist.changed', room: spec, external: true, info, deleted: info === null && this.#dirsFor(handle) !== null });
            return;
        }
        this.#enqueue(room, () => {
            // Our own save: same size and modification time as right after we wrote it, so skip re-reading it.
            const nowKey = fileKey(room.filePath);
            log.debug(`file event ${room.local}: own=${room.ownFileKey} now=${nowKey}`);
            if (room.ownFileKey && room.ownFileKey === nowKey) return;
            const fresh = readChatLines(room.filePath);
            const cache = room.cache;
            if (cache && cache.length === fresh.length && cache.every((line, i) => line === fresh[i])) return; // our own write
            room.cache = fresh;
            room.ownFileKey = fileKey(room.filePath);
            this.#fileSize(room, true);
            room.rev++;
            this.#recordRev(room, null);
            log.debug(`external change detected for ${room.local}`);
            this.#broadcastRoom(room, { t: 'chat.reload', room: room.local, rev: room.rev, reason: 'external' });
            this.#clearLocks(room);
            const info = chatListInfo(fresh, room.filePath);
            this.#broadcastUser(handle, { t: 'chatlist.changed', room: spec, external: true, info, deleted: info === null });
        });
    }

    /** Called by the watcher when a non-chat entity changed on disk. */
    onEntityFileChanged(handle, kind, id) {
        const last = this.recentNotices.get(kind) ?? 0;
        if (now() - last < 3000) return; // already announced by a tab
        this.#broadcastUser(handle, { t: 'entity.changed', kind, action: 'external', id, from: null });
    }

    // ------------------------------------------------------------------ status / shutdown

    status(handle) {
        const user = this.users.get(handle);
        return {
            protocol: PROTOCOL,
            version: VERSION,
            epoch: this.epoch,
            tabs: user ? [...user.clients].map(c => ({ tabId: c.tabId, label: c.label, room: c.room?.local ?? null, connected: isOpen(c.ws) })) : [],
            ops: [...this.ops.values()].filter(op => op.room.handle === handle).map(op => ({ room: op.room.local, ...this.#opInfo(op) })),
            pendingTasks: [...this.tasks.values()].filter(t => t.handle === handle).length,
        };
    }

    async shutdown() {
        clearInterval(this.heartbeat);
        // Replies being received, or received but not saved yet: write what there is to disk first, so nothing
        // depends on how much time is left. Then end them like Stop does, which lets an open tab save the reply
        // itself while the server is still up. Whatever isn't saved by then is saved after the next start.
        const waiting = [];
        for (const op of [...this.ops.values()]) {
            const stream = op.stream;
            if (!stream) continue;
            const task = op.task ?? this.#plainTask(op);
            if (this.#replyUnsaved(op)) {
                this.#persistTask(task, stream);
                op.persisted = task;
                if (!op.orphaned && op.owner && isOpen(op.owner.ws)) waiting.push(op);
            }
            if (!stream.done) {
                stream.endReason = 'shutdown';
                clearTimeout(stream.maxTimer);
                stream.done = true;
                try { stream.loopback?.request?.destroy(); } catch { /* ignore */ }
                try { stream.upstream?.destroy(); } catch { /* ignore */ }
                try { if (!stream.ownerRes.writableEnded) stream.ownerRes.end(); } catch { /* ignore */ }
                for (const listener of stream.listeners) { try { listener.end(); } catch { /* ignore */ } }
            }
        }
        const until = async (done, ms) => {
            const end = now() + ms;
            while (!done() && now() < end) await new Promise(resolve => setTimeout(resolve, 50));
        };
        await until(() => waiting.every(op => op.savedStream === op.stream.id), SHUTDOWN_REPLY_MS);
        // Saves that already reached the plugin are finished before the server goes.
        await until(() => ![...this.rooms.values()].some(room => room.busy), SHUTDOWN_SAVES_MS);
        for (const op of this.ops.values()) {
            if (op.persisted && op.savedStream === op.stream.id) this.store.deleteTask(op.persisted.handle, op.persisted.taskId);
        }
        this.closing = true;
        for (const [server, handler] of this.servers) server.off('upgrade', handler);
        this.servers = [];
        for (const ws of this.wss.clients) {
            try { ws.close(1001, 'server shutting down'); } catch { /* ignore */ }
        }
        for (const transport of this.sseTransports) transport.close();
        this.sseTransports.clear();
        this.wss.close();
        this.watchers.closeAll();
    }
}
