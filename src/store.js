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

    /** @returns {any[]} */
    loadTasks() {
        const result = [];
        if (!fs.existsSync(this.root)) return result;
        for (const user of fs.readdirSync(this.root)) {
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
