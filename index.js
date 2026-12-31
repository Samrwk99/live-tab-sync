import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PLUGIN_ID, PROTOCOL, VERSION, WS_PATH } from './src/constants.js';
import { Hub, FEATURES } from './src/hub.js';
import { log } from './src/log.js';

const pluginDir = path.dirname(fileURLToPath(import.meta.url));

export const info = {
    id: PLUGIN_ID,
    name: 'Live Tab Sync',
    description: 'Keeps every tab and device connected to this server in sync in real time: chats, streams, characters, presets, World Info and Quick Replies. Requires the Live Tab Sync UI extension.',
};

/** @type {Hub|null} */
let hub = null;

/**
 * @param {import('express').Router} router
 */
export async function init(router) {
    hub = new Hub({ dataDir: path.join(pluginDir, 'data') });

    const wrap = (fn) => async (req, res) => {
        try {
            await fn(req, res);
        } catch (error) {
            log.error(`${req.method} ${req.path} failed`, error);
            if (!res.headersSent) res.status(500).json({ error: 'lts-internal', detail: String(error?.message || error) });
            else res.end();
        }
    };

    router.get('/info', (req, res) => {
        res.json({
            id: PLUGIN_ID,
            protocol: PROTOCOL,
            version: VERSION,
            epoch: hub.epoch,
            features: FEATURES,
        });
    });

    router.post('/ticket', (req, res) => {
        if (!req.user?.profile?.handle) return res.sendStatus(403);
        const ticket = hub.issueTicket(req);
        res.json({ ticket, wsPath: WS_PATH, protocol: PROTOCOL, epoch: hub.epoch });
    });

    // SSE fallback transport: server-to-tab events plus a POST channel for tab-to-server messages.
    router.get('/events', (req, res) => hub.openEventStream(req, res));
    router.post('/send', (req, res) => hub.handleSend(req, res));

    router.get('/status', (req, res) => res.json(hub.status(req.user.profile.handle)));
    router.post('/proxy/generate', wrap((req, res) => hub.handleGenerate(req, res)));
    router.post('/proxy/save', wrap((req, res) => hub.handleSave(req, res)));
    router.get('/stream/:id', wrap((req, res) => hub.handleStreamReplay(req, res)));
    router.post('/stop', (req, res) => hub.handleStopRequest(req, res));
    router.post('/commit', wrap((req, res) => hub.handleCommit(req, res)));

    log.info(`v${VERSION} loaded (protocol ${PROTOCOL}).`);
}

export async function exit() {
    await hub?.shutdown();
    hub = null;
}

export default { info, init, exit };
