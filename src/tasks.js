// Finishing generations whose tab went away: parse the buffered raw stream with SillyTavern's own parsers,
// relay it live to the room if asked, then hand the final text back to the plugin to save.
import { script, st, openai } from './st.js';
import { state, PLUGIN_BASE, specKey, log, toast, sleep } from './state.js';
import * as socket from './socket.js';
import { beginLive, applyLiveState, runPostprocess } from './room.js';

const running = new Set();

function makeDeltaParser(meta) {
    if (meta?.mainApi === 'openai') {
        const parseState = { reasoning: '', images: [], signature: null, toolSignatures: {}, toolCalls: [] };
        return {
            parseState,
            delta(data) {
                return openai.getStreamingReply(data, parseState, {
                    chatCompletionSource: meta.source,
                    overrideShowThoughts: meta.showThoughts,
                }) || '';
            },
            reasoning: () => parseState.reasoning,
        };
    }
    let reasoning = '';
    return {
        delta(data) {
            if (data?.choices?.[0]?.index > 0 || data?.index > 0) return ''; // extra swipes
            reasoning += data?.choices?.[0]?.reasoning ?? data?.choices?.[0]?.thinking ?? '';
            return data?.choices?.[0]?.text
                ?? data?.choices?.[0]?.delta?.content
                ?? data?.content
                ?? data?.token
                ?? data?.output
                ?? '';
        },
        reasoning: () => reasoning,
    };
}

function parseNonStreaming(text, meta) {
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        return { mes: '', reasoning: '' };
    }
    let mes = '';
    try {
        mes = script.extractMessageFromData?.(data, meta?.mainApi) ?? '';
    } catch { /* fall through */ }
    if (!mes) {
        mes = data?.choices?.[0]?.message?.content
            ?? data?.choices?.[0]?.text
            ?? data?.content?.find?.(x => x.type === 'text')?.text
            ?? data?.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text).join('')
            ?? data?.results?.[0]?.text
            ?? data?.output
            ?? '';
    }
    const reasoning = data?.choices?.[0]?.message?.reasoning_content ?? data?.choices?.[0]?.message?.reasoning ?? '';
    return { mes: String(mes ?? ''), reasoning: String(reasoning ?? '') };
}

function cleanUp(text, meta, inRoom) {
    if (!inRoom || typeof script.cleanUpMessage !== 'function') return text;
    try {
        return script.cleanUpMessage({
            getMessage: text,
            isImpersonate: false,
            isContinue: meta?.type === 'continue',
            displayIncompleteSentences: true,
            stoppingStrings: null,
            includeUserPromptBias: false,
        });
    } catch {
        return text;
    }
}

/** Bytes the first `length` characters of a string take in UTF-8. */
function utf8Length(text, length) {
    let bytes = 0;
    for (let i = 0; i < length; i++) {
        const c = text.charCodeAt(i);
        if (c < 0x80) bytes += 1;
        else if (c < 0x800) bytes += 2;
        else if (c >= 0xd800 && c <= 0xdbff && i + 1 < length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i++;
            } else {
                bytes += 3;
            }
        } else bytes += 3;
    }
    return bytes;
}

socket.on('task.parse', async (msg) => {
    if (running.has(msg.taskId)) return;
    running.add(msg.taskId);
    try {
        await runTask(msg);
    } catch (error) {
        log.warn('task failed', error);
        socket.send({ t: 'task.failed', taskId: msg.taskId, error: String(error?.message || error) });
    } finally {
        running.delete(msg.taskId);
    }
});

async function runTask(msg) {
    const inRoom = state.room?.local === msg.roomLocal;
    const relay = msg.relay && inRoom;
    log.info(`finishing a generation for another tab (${msg.roomLocal})`);

    if (relay) {
        if (state.room) state.room.busy = state.room.busy ?? { opId: msg.opId, kind: 'generate' };
        if (!state.live && msg.begin?.message) {
            beginLive({ messageId: msg.begin.messageId, message: msg.begin.message, opId: msg.opId, type: msg.meta?.type ?? '' });
        }
    }
    // Thinking time, counted like SillyTavern does: from the request until the reply text starts. Carry on from
    // what the closed tab last reported if this tab was watching it; otherwise start from the request time.
    const prior = state.live?.opId === msg.opId ? state.live.think : null;
    const requestedAt = Number.isFinite(Number(msg.streamAgeMs)) && msg.streamAgeMs !== null ? Date.now() - Number(msg.streamAgeMs) : null;
    let thinkStart = prior && Number.isFinite(prior.ms) ? prior.at - prior.ms : null;
    let thinkEnd = prior && Number.isFinite(prior.ms) && prior.state !== 'thinking' ? prior.at : null;
    let reasoningSeen = !!(prior && prior.state !== 'none');
    /** Where the reply text starts in the stream (bytes), so the plugin can time the thinking exactly. */
    let contentStartByte = null;

    const originalFetch = socket.getOriginalFetch();
    const res = await originalFetch(`${PLUGIN_BASE}/stream/${encodeURIComponent(msg.streamId)}`, { headers: script.getRequestHeaders() });
    if (!res.ok || !res.body) throw new Error(`stream replay HTTP ${res.status}`);
    const upstreamStatus = Number(res.headers.get('X-LTS-Status') || 200);
    if (upstreamStatus < 200 || upstreamStatus >= 300) throw new Error(`upstream status ${upstreamStatus}`);

    const meta = msg.meta ?? {};
    const parser = makeDeltaParser(meta);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let consumedBytes = 0;
    let raw = '';
    let text = '';
    let mode = null; // 'sse' | 'json'
    let seq = 0;
    let lastSent = 0;
    const baseMes = meta.type === 'continue' ? String(msg.begin?.message?.mes ?? '') : '';

    const pushLive = (force) => {
        if (!relay) return;
        const now = Date.now();
        if (!force && now - lastSent < 60) return;
        lastSent = now;
        const shown = baseMes + text;
        const thoughts = parser.reasoning();
        if (force && reasoningSeen && thinkEnd === null) thinkEnd = now;
        const think = !reasoningSeen || thinkStart === null ? { state: 'none', ms: null } : { state: thinkEnd === null ? 'thinking' : 'done', ms: Math.max(0, (thinkEnd ?? now) - thinkStart) };
        applyLiveState({ mes: shown, reasoning: thoughts, think });
        socket.send({ t: 'stream.state', opId: msg.opId, seq: ++seq, mes: shown, reasoning: thoughts, think });
    };

    const handleEvent = (block, startByte = null) => {
        const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
        if (!data || data === '[DONE]') return;
        let parsed;
        try {
            parsed = JSON.parse(data);
        } catch {
            return;
        }
        if (parsed?.error) return;
        const textBefore = text.length;
        try {
            text += parser.delta(parsed);
        } catch (error) {
            log.debug('delta parse failed', error);
        }
        const now = Date.now();
        if (!reasoningSeen && parser.reasoning()) {
            reasoningSeen = true;
            if (thinkStart === null) thinkStart = requestedAt ?? now;
        }
        if (text.length > textBefore && contentStartByte === null) {
            contentStartByte = startByte;
            if (reasoningSeen && thinkEnd === null) thinkEnd = now;
        }
    };

    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        if (!mode) {
            const head = (raw + chunk).trimStart();
            if (head.length) mode = head.startsWith('{') ? 'json' : 'sse';
        }
        if (mode === 'json') {
            raw += chunk;
            continue;
        }
        buffer += chunk;
        for (;;) {
            const end = /\r?\n\r?\n/.exec(buffer);
            if (!end) break;
            const startByte = consumedBytes;
            consumedBytes += utf8Length(buffer, end.index + end[0].length);
            const part = buffer.slice(0, end.index);
            buffer = buffer.slice(end.index + end[0].length);
            handleEvent(part, startByte);
        }
        pushLive(false);
    }
    buffer += decoder.decode();
    if (mode === 'json') {
        const result = parseNonStreaming(raw, meta);
        text = result.mes;
        if (result.reasoning) parser.reasoning = () => result.reasoning;
    } else if (buffer.trim()) {
        handleEvent(buffer, consumedBytes);
    }
    pushLive(true);
    if (reasoningSeen && thinkEnd === null) thinkEnd = Date.now();

    const finalText = cleanUp(text, meta, inRoom);
    const commit = await originalFetch(`${PLUGIN_BASE}/commit`, {
        method: 'POST',
        headers: script.getRequestHeaders(),
        body: JSON.stringify({
            taskId: msg.taskId,
            mes: finalText,
            reasoning: parser.reasoning(),
            tabId: state.tabId,
            // -1: not a streamed reply, so no exact timing. null: no reply text (it thought until the end).
            contentStartByte: mode === 'sse' ? contentStartByte : -1,
            thinkingMs: mode === 'sse' && reasoningSeen && thinkStart !== null ? Math.max(0, (thinkEnd ?? Date.now()) - thinkStart) : null,
        }),
    });
    if (!commit.ok) throw new Error(`commit HTTP ${commit.status}`);
    const result = await commit.json();
    log.info('generation committed', result);

    if (result.postprocess === 'self' && state.room?.local === msg.roomLocal && Number.isInteger(result.messageId)) {
        // Wait for our own patch to land, then run the side effects exactly once here.
        for (let i = 0; i < 30 && !(st.chat.length > result.messageId && !state.live); i++) await sleep(100);
        await runPostprocess(result.messageId, msg.roomLocal, { groupChain: msg.genType === 'group' });
    }
}

socket.on('op.adopt', (msg) => {
    if (state.room?.local !== msg.room) return;
    toast('info', 'This tab is taking over a reply whose tab closed.', 'Live Tab Sync', { timeOut: 3000 });
});

export { specKey };
