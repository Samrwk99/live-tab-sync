const PREFIX = '[live-tab-sync]';
let debug = process.env.LTS_DEBUG === '1';

export function setDebug(value) {
    debug = !!value;
}

export const log = {
    info: (...args) => console.log(PREFIX, ...args),
    warn: (...args) => console.warn(PREFIX, ...args),
    error: (...args) => console.error(PREFIX, ...args),
    debug: (...args) => { if (debug) console.debug(PREFIX, new Date().toISOString().slice(11, 23), ...args); },
};
