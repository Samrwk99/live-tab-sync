import fs from 'node:fs';
import path from 'node:path';
import { log } from './log.js';

/**
 * Sidecar storage inside the plugin's own folder. Never touches SillyTavern user data.
 * Layout: data/<handle>/tasks/<taskId>.json and data/<handle>/postprocess.json
 */
export class Store {
    /** @param {string} root */
    constructor(root) {
        this.root = root;
    }

    #userDir(handle) {
        const safe = String(handle).replace(/[^a-z0-9_-]/gi, '_');
        return path.join(this.root, safe);
    }

    #write(file, data) {
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const tmp = `${file}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(data));
            fs.renameSync(tmp, file);
        } catch (error) {
            log.warn('Failed to write sidecar file', file, error.message);
        }
    }

    saveTask(task) {
        this.#write(path.join(this.#userDir(task.handle), 'tasks', `${task.taskId}.json`), task);
    }

    deleteTask(handle, taskId) {
        try {
            fs.rmSync(path.join(this.#userDir(handle), 'tasks', `${taskId}.json`), { force: true });
        } catch { /* ignore */ }
    }

    // ------------------------------------------------------------------ journal
    // While a reply is being received, its raw text is appended to a small file about twice a second, so a
    // server that is killed (or a computer that loses power) mid-reply still has what arrived. The file is
    // deleted as soon as the reply is in the chat.

    #journalPath(handle, taskId, ext) {
        return path.join(this.#userDir(handle), 'journal', `${taskId}.${ext}`);
    }

    saveJournalInfo(task) {
        this.#write(this.#journalPath(task.handle, task.taskId, 'json'), task);
    }

    /** @returns {Promise<void>} */
    async appendJournal(handle, taskId, data) {
        try {
            await fs.promises.appendFile(this.#journalPath(handle, taskId, 'raw'), data);
        } catch (error) {
            log.debug('journal write failed', error.message);
        }
    }

    deleteJournal(handle, taskId) {
        for (const ext of ['json', 'raw']) {
            try { fs.rmSync(this.#journalPath(handle, taskId, ext), { force: true }); } catch { /* ignore */ }
        }
    }

    /** Turns journals left by a server that didn't shut down properly into ordinary pending tasks. */
    #recoverJournals(user) {
        const dir = path.join(this.root, user, 'journal');
        if (!fs.existsSync(dir)) return;
        for (const file of fs.readdirSync(dir)) {
            if (!file.endsWith('.json')) continue;
            const base = file.slice(0, -5);
            try {
                const task = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
                const rawFile = path.join(dir, `${base}.raw`);
                const raw = fs.existsSync(rawFile) ? fs.readFileSync(rawFile, 'utf8') : '';
                if (raw && !fs.existsSync(path.join(this.root, user, 'tasks', `${base}.json`))) this.saveTask({ ...task, raw });
            } catch (error) {
                log.warn('Dropping unreadable journal', file, error.message);
            }
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }

    /** @returns {any[]} */
    loadTasks() {
        const result = [];
        if (!fs.existsSync(this.root)) return result;
        for (const user of fs.readdirSync(this.root)) {
            this.#recoverJournals(user);
            const dir = path.join(this.root, user, 'tasks');
            if (!fs.existsSync(dir)) continue;
            for (const file of fs.readdirSync(dir)) {
                if (!file.endsWith('.json')) continue;
                try {
                    result.push(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));
                } catch (error) {
                    log.warn('Dropping unreadable task file', file, error.message);
                }
            }
        }
        return result;
    }

    /** @returns {Record<string, any>} roomKey -> marker */
    loadPostprocess(handle) {
        try {
            return JSON.parse(fs.readFileSync(path.join(this.#userDir(handle), 'postprocess.json'), 'utf8'));
        } catch {
            return {};
        }
    }

    savePostprocess(handle, markers) {
        this.#write(path.join(this.#userDir(handle), 'postprocess.json'), markers);
    }
}
