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
    // Thinking time: carry on from what the closed tab last reported, if this tab was watching it.
    const prior = state.live?.opId === msg.opId ? state.live.think : null;
    let thinkStart = prior && Number.isFinite(prior.ms) ? prior.at - prior.ms : null;
    let thinkEnd = prior && Number.isFinite(prior.ms) && prior.state !== 'thinking' ? prior.at : null;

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
        if (thoughts && thinkStart === null) thinkStart = now;
        if (thinkStart !== null && thinkEnd === null && (text.trim() || force)) thinkEnd = now;
        const think = thinkStart === null ? { state: 'none', ms: null } : { state: thinkEnd === null ? 'thinking' : 'done', ms: Math.max(0, (thinkEnd ?? now) - thinkStart) };
        applyLiveState({ mes: shown, reasoning: thoughts, think });
        socket.send({ t: 'stream.state', opId: msg.opId, seq: ++seq, mes: shown, reasoning: thoughts, think });
    };

    const handleEvent = (block) => {
        const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
        if (!data || data === '[DONE]') return;
        let parsed;
        try {
            parsed = JSON.parse(data);
        } catch {
            return;
        }
        if (parsed?.error) return;
        try {
            text += parser.delta(parsed);
        } catch (error) {
            log.debug('delta parse failed', error);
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
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() ?? '';
        for (const part of parts) handleEvent(part);
        pushLive(false);
    }
    buffer += decoder.decode();
    if (mode === 'json') {
        const result = parseNonStreaming(raw, meta);
        text = result.mes;
        if (result.reasoning) parser.reasoning = () => result.reasoning;
    } else if (buffer.trim()) {
        handleEvent(buffer);
    }
    pushLive(true);

    const finalText = cleanUp(text, meta, inRoom);
    const commit = await originalFetch(`${PLUGIN_BASE}/commit`, {
        method: 'POST',
        headers: script.getRequestHeaders(),
        body: JSON.stringify({ taskId: msg.taskId, mes: finalText, reasoning: parser.reasoning(), tabId: state.tabId }),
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
