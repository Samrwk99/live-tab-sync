import fs from 'node:fs';
import path from 'node:path';
import { log } from './log.js';

/** Upper bound on watched character chat folders (each costs one OS file watch). */
const MAX_CHAT_DIR_WATCHES = 4000;

/**
 * Watches a user's data directories to catch changes that did not go through a synced tab
 * (other tools, manual edits, tabs without the extension). Purely a safety net.
 */
export class Watchers {
    /** @param {import('./hub.js').Hub} hub */
    constructor(hub) {
        this.hub = hub;
        /** @type {Map<string, fs.FSWatcher[]>} */
        this.byHandle = new Map();
        this.timers = new Map();
    }

    ensure(handle, dirs) {
        if (this.byHandle.has(handle) || !dirs) return;
        const watchers = [];
        // Plain (non-recursive) watches on each folder. Node's recursive watcher on Linux tracks individual
        // files and loses them when a file is replaced by an atomic save, which is how SillyTavern writes chats.
        const add = (dir, onEvent) => {
            if (!dir || !fs.existsSync(dir)) return null;
            try {
                const watcher = fs.watch(dir, (_event, filename) => {
                    if (filename) onEvent(String(filename));
                });
                watcher.on('error', (error) => log.debug('watcher error', dir, error.message));
                watchers.push(watcher);
                return watcher;
            } catch (error) {
                log.warn(`Cannot watch ${dir}: ${error.message}`);
                return null;
            }
        };

        // Chats live in one folder per character, so watch the root (for new folders) and every folder in it.
        /** @type {Map<string, fs.FSWatcher>} */
        const chatDirsWatched = new Map();
        const onChatFile = (sub, name) => {
            if (!name.endsWith('.jsonl')) return;
            const chatFile = name.slice(0, -'.jsonl'.length);
            this.#debounce(`${handle}|chat|${sub}/${name}`, () => this.hub.onChatFileChanged(handle, { type: 'c', avatar: `${sub}.png`, file: chatFile }));
        };
        const watchChatDir = (sub) => {
            if (chatDirsWatched.has(sub) || chatDirsWatched.size >= MAX_CHAT_DIR_WATCHES) return;
            const full = path.join(dirs.chats, sub);
            try {
                if (!fs.statSync(full).isDirectory()) return;
            } catch {
                return;
            }
            const watcher = add(full, (name) => onChatFile(sub, name));
            if (watcher) chatDirsWatched.set(sub, watcher);
        };
        // A folder that was deleted and created again (a character removed and added back) leaves a dead watcher
        // behind, so an entry change in the root replaces whatever watcher that folder had.
        const rewatchChatDir = (sub) => {
            const old = chatDirsWatched.get(sub);
            if (old) {
                try { old.close(); } catch { /* ignore */ }
                chatDirsWatched.delete(sub);
            }
            watchChatDir(sub);
        };
        if (dirs.chats && fs.existsSync(dirs.chats)) {
            for (const sub of fs.readdirSync(dirs.chats)) watchChatDir(sub);
            add(dirs.chats, (name) => rewatchChatDir(name));
            if (chatDirsWatched.size >= MAX_CHAT_DIR_WATCHES) log.warn(`Watching only the first ${MAX_CHAT_DIR_WATCHES} character chat folders.`);
        }
        add(dirs.groupChats, (file) => {
            if (!file.endsWith('.jsonl') || file.includes(path.sep)) return;
            const id = file.slice(0, -'.jsonl'.length);
            this.#debounce(`${handle}|gchat|${file}`, () => this.hub.onChatFileChanged(handle, { type: 'g', id }));
        });

        const entityDirs = [
            ['character', dirs.characters, (f) => f.endsWith('.png') && !f.includes(path.sep)],
            ['group', dirs.groups, (f) => f.endsWith('.json')],
            ['worldinfo', dirs.worlds, (f) => f.endsWith('.json')],
            ['quickreply', dirs.quickreplies, (f) => f.endsWith('.json')],
            ['preset:openai', dirs.openAI_Settings, (f) => f.endsWith('.json')],
            ['preset:textgenerationwebui', dirs.textGen_Settings, (f) => f.endsWith('.json')],
            ['preset:kobold', dirs.koboldAI_Settings, (f) => f.endsWith('.json')],
            ['preset:novel', dirs.novelAI_Settings, (f) => f.endsWith('.json')],
            ['preset:instruct', dirs.instruct, (f) => f.endsWith('.json')],
            ['preset:context', dirs.context, (f) => f.endsWith('.json')],
            ['preset:sysprompt', dirs.sysprompt, (f) => f.endsWith('.json')],
            ['preset:reasoning', dirs.reasoning, (f) => f.endsWith('.json')],
        ];
        for (const [kind, dir, filter] of entityDirs) {
            add(dir, (file) => {
                if (!filter(file)) return;
                this.#debounce(`${handle}|${kind}|${file}`, () => this.hub.onEntityFileChanged(handle, kind, file), 700);
            });
        }

        this.byHandle.set(handle, watchers);
        log.debug(`watching ${watchers.length} directories for ${handle}`);
    }

    #debounce(key, fn, ms = 300) {
        clearTimeout(this.timers.get(key));
        const timer = setTimeout(() => {
            this.timers.delete(key);
            try { fn(); } catch (error) { log.error('watcher handler failed', error); }
        }, ms);
        timer.unref?.();
        this.timers.set(key, timer);
    }

    closeAll() {
        for (const watchers of this.byHandle.values()) {
            for (const watcher of watchers) {
                try { watcher.close(); } catch { /* ignore */ }
            }
        }
        this.byHandle.clear();
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
    }
}
