import http from 'node:http';
import https from 'node:https';
import { log } from './log.js';

const httpAgent = new http.Agent({ keepAlive: false });
const httpsAgent = new https.Agent({ keepAlive: false, rejectUnauthorized: false });

/** Request headers forwarded from the originating browser request to the core route. */
const FORWARD_HEADERS = ['cookie', 'x-csrf-token', 'authorization', 'host', 'user-agent', 'accept-language'];

/** Response headers that must not be copied from the core route to the browser. */
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer']);

/**
 * Captures what is needed to call back into the same server as the given request.
 * @param {import('express').Request} req
 */
export function captureOrigin(req) {
    const socket = req.socket;
    const headers = {};
    for (const name of FORWARD_HEADERS) {
        const value = req.headers[name];
        if (value !== undefined) headers[name] = value;
    }
    return {
        secure: !!socket.encrypted,
        port: socket.localPort,
        localAddress: socket.localAddress,
        headers,
    };
}

function hostCandidates(origin) {
    const list = [];
    const local = String(origin.localAddress || '');
    const isV6 = local.includes(':') && !local.startsWith('::ffff:');
    list.push(isV6 ? '::1' : '127.0.0.1');
    let cleaned = local.startsWith('::ffff:') ? local.slice(7) : local;
    if (cleaned && !list.includes(cleaned)) list.push(cleaned);
    return list;
}

/**
 * Sends a POST to a core route on this server, reusing the original browser auth headers.
 * Resolves with the response once headers arrive. The returned `request` can be destroyed to abort.
 * @param {ReturnType<typeof captureOrigin>} origin
 * @param {string} path
 * @param {string} body
 * @returns {{ request: http.ClientRequest|null, response: Promise<http.IncomingMessage> }}
 */
export function loopbackPost(origin, path, body) {
    const holder = { request: null };
    const response = (async () => {
        const candidates = hostCandidates(origin);
        let lastError;
        for (const host of candidates) {
            try {
                return await new Promise((resolve, reject) => {
                    const mod = origin.secure ? https : http;
                    const req = mod.request({
                        host,
                        port: origin.port,
                        path,
                        method: 'POST',
                        agent: origin.secure ? httpsAgent : httpAgent,
                        headers: {
                            ...origin.headers,
                            'content-type': 'application/json',
                            'content-length': Buffer.byteLength(body),
                            'x-lts-loopback': '1',
                        },
                    }, resolve);
                    holder.request = req;
                    req.on('error', reject);
                    req.end(body);
                });
            } catch (error) {
                lastError = error;
                if (error?.code !== 'ECONNREFUSED' && error?.code !== 'EADDRNOTAVAIL') break;
                log.debug(`loopback to ${host} failed (${error.code}), trying next candidate`);
            }
        }
        throw lastError;
    })();
    return {
        get request() { return holder.request; },
        response,
    };
}

/**
 * Reads a full response body as a string.
 * @param {http.IncomingMessage} res
 */
export async function readBody(res) {
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
}

/**
 * Copies safe response headers from a core response to the browser response.
 * @param {http.IncomingMessage} from
 * @param {import('express').Response} to
 */
export function copyHeaders(from, to) {
    for (const [name, value] of Object.entries(from.headers)) {
        if (HOP_HEADERS.has(name.toLowerCase())) continue;
        if (value !== undefined) to.setHeader(name, value);
    }
}
