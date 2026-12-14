/**
 * Computes the difference between two serialized chat files.
 * Both arrays hold one JSON string per JSONL line; index 0 is the chat header.
 * The result is expressed in message space (header excluded).
 * @param {string[]} prev Previous lines
 * @param {string[]} next New lines
 * @returns {{ header: boolean, start: number, deleteCount: number, insert: string[], noop: boolean }}
 */
export function diffChat(prev, next) {
    const header = (prev[0] ?? '') !== (next[0] ?? '');
    const a = prev.slice(1);
    const b = next.slice(1);

    let start = 0;
    const minLen = Math.min(a.length, b.length);
    while (start < minLen && a[start] === b[start]) start++;

    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
        endA--;
        endB--;
    }

    const deleteCount = endA - start;
    const insert = b.slice(start, endB);
    const noop = !header && deleteCount === 0 && insert.length === 0;
    return { header, start, deleteCount, insert, noop };
}

/**
 * Size of a diff in bytes (approximate, for deciding between patch and reload).
 * @param {{ insert: string[] }} diff
 * @param {string} headerLine
 */
export function diffSize(diff, headerLine) {
    let size = diff.header ? headerLine.length : 0;
    for (const line of diff.insert) size += line.length;
    return size;
}
