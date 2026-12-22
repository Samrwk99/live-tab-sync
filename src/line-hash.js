// Fingerprints used to check incremental chat saves. The server plugin has an identical copy
// (src/fingerprint.js); both must stay the same. This file isn't called fingerprint.js because privacy
// filter lists (EasyPrivacy: uBlock Origin, Brave, AdGuard) block any script with that name, which stopped
// the whole extension from loading.
// Each line gets two 32-bit FNV-1a style hashes over its UTF-16 code units (64 bits together).
// A run of lines is fingerprinted by folding the per-line hashes and the run's length.

const P1 = 0x01000193;
const P2 = 0x5bd1e995;

/**
 * Hashes one line into out[index] of two arrays.
 * @param {string} s
 * @param {Uint32Array|number[]} ha
 * @param {Uint32Array|number[]} hb
 * @param {number} index
 */
export function hashLineInto(s, ha, hb, index) {
    let a = 0x811c9dc5;
    let b = 0x9747b28c;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        a = Math.imul(a ^ c, P1);
        b = Math.imul(b ^ c, P2);
        b ^= b >>> 15;
    }
    ha[index] = a >>> 0;
    hb[index] = (b ^ s.length) >>> 0;
}

/** Per-line hashes of a list of lines. */
export function hashLines(lines) {
    const ha = new Array(lines.length);
    const hb = new Array(lines.length);
    for (let i = 0; i < lines.length; i++) hashLineInto(lines[i], ha, hb, i);
    return { ha, hb };
}

/**
 * Fingerprint of lines [from, to) given their per-line hashes, as two unsigned 32-bit numbers.
 * @returns {[number, number]}
 */
export function runFingerprint(ha, hb, from, to) {
    let a = 0x811c9dc5 ^ (to - from);
    let b = 0x2545f491 ^ (to - from);
    for (let i = from; i < to; i++) {
        a = Math.imul(a ^ ha[i], P1);
        a ^= a >>> 13;
        b = Math.imul(b ^ hb[i], P2);
        b ^= b >>> 15;
    }
    return [a >>> 0, b >>> 0];
}
