export const PLUGIN_ID = 'live-tab-sync';
export const PROTOCOL = 2;
export const VERSION = '1.6.0';
export const BASE_PATH = `/api/plugins/${PLUGIN_ID}`;
export const WS_PATH = `${BASE_PATH}/ws`;

/** Core generation routes the generate proxy may forward to. */
export const GENERATE_TARGETS = new Set([
    '/api/backends/chat-completions/generate',
    '/api/backends/text-completions/generate',
    '/api/backends/kobold/generate',
    '/api/novelai/generate',
]);

/** Core chat save routes the save proxy may forward to. */
export const SAVE_TARGETS = new Set([
    '/api/chats/save',
    '/api/chats/group/save',
]);

export const TICKET_TTL_MS = 30_000;
export const HEARTBEAT_MS = 15_000;
export const CLIENT_GRACE_MS = 8_000;
export const STOP_GRACE_MS = 1_500;
export const ROOM_EMPTY_GRACE_MS = 10_000;
export const IDLE_LOCK_LEASE_MS = 10_000;
export const STREAM_BUFFER_CAP = 8 * 1024 * 1024;
export const STREAM_RETENTION_MS = 120_000;
export const PATCH_MAX_BYTES = 512 * 1024;
export const PATCH_MAX_ITEMS = 200;
export const ROOM_CACHE_LIMIT = 64;
/** Idle chats are dropped from memory beyond this many characters (about 256 MB). */
export const CACHE_BYTE_BUDGET = 256 * 1024 * 1024;
export const DEFAULT_MAX_DURATION_MS = 10 * 60_000;
export const TASK_CLAIM_TIMEOUT_MS = 60_000;
/** How often a reply being received is written to the plugin's folder (see the journal in store.js). */
export const JOURNAL_MS = 500;
/** On shutdown: how long tabs get to save a reply that was cut off, and how long running saves may take. */
export const SHUTDOWN_REPLY_MS = 2_000;
export const SHUTDOWN_SAVES_MS = 8_000;

/** Pending commit tasks and post-processing markers older than this are discarded on load. */
export const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
