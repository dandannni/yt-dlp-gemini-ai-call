// ==============================================================================
// Real-Time Conversation Bridge: Twilio Media Streams <-> Gemini Live API
// Pure Node.js G.711 mu-law (8kHz) <-> PCM16 (16kHz in / 24kHz out) WebSocket bridge
// ==============================================================================
import { WebSocketServer, WebSocket } from "ws";
import { CONFIG } from "../config.js";
import { getUser } from "../db.js";
import { discoverLiveBidiModels } from "./gemini.js";
import { recordFailure } from "./logger.js";

const LIVE_MODELS = [
    "models/gemini-2.5-flash-native-audio-preview-12-2025",
    "models/gemini-live-2.5-flash-native-audio",
    "models/gemini-2.0-flash-live-001",
    "models/gemini-2.0-flash-exp"
];

// Track whether caller exited Live Call using '#' (shortcut) vs '*' (back to chat menu)
export const liveExitTargets = new Map();

// ITU-T G.711 mu-law lookup table (8-bit mu-law -> 16-bit signed linear PCM)
const MULAW_TO_LINEAR = new Int16Array(256);
(() => {
    for (let i = 0; i < 256; i++) {
        let u = ~i & 0xff;
        const sign = u & 0x80;
        const exp = (u >> 4) & 0x07;
        const mantissa = u & 0x0f;
        let sample = ((mantissa << 3) + 0x84) << exp;
        sample -= 0x84;
        MULAW_TO_LINEAR[i] = sign ? -sample : sample;
    }
})();

export function linearToMulaw(sample) {
    const BIAS = 0x84;
    const CLIP = 32635;
    let sign = 0;
    if (sample < 0) {
        sign = 0x80;
        sample = -sample;
    }
    if (sample > CLIP) sample = CLIP;
    sample += BIAS;

    let exp = 7;
    for (let mask = 0x4000; (sample & mask) === 0 && exp > 0; exp--, mask >>= 1) {}
    const mantissa = (sample >> (exp + 3)) & 0x0f;
    return ~(sign | (exp << 4) | mantissa) & 0xff;
}

/**
 * Upsample Twilio 8kHz mu-law buffer -> 16kHz 16-bit LE PCM Buffer for Gemini Live
 */
export function mulaw8kToPcm16k(mulawBuf, state = { prevSample: 0 }) {
    const len = mulawBuf.length;
    const out = Buffer.allocUnsafe(len * 4); // 2 samples per input byte * 2 bytes per sample
    let prev = state.prevSample || 0;
    for (let i = 0; i < len; i++) {
        const curr = MULAW_TO_LINEAR[mulawBuf[i]];
        const mid = (prev + curr) >> 1;
        out.writeInt16LE(mid, i * 4);
        out.writeInt16LE(curr, i * 4 + 2);
        prev = curr;
    }
    state.prevSample = prev;
    return out;
}

/**
 * Downsample Gemini 24kHz 16-bit LE PCM Buffer -> 8kHz mu-law Buffer for Twilio Media Streams
 */
export function pcm24kToMulaw8k(pcmBuf) {
    const totalSamples = Math.floor(pcmBuf.length / 2);
    const outLen = Math.floor(totalSamples / 3);
    const out = Buffer.allocUnsafe(outLen);
    for (let i = 0; i < outLen; i++) {
        const idx = i * 6; // 3 samples * 2 bytes
        const s0 = pcmBuf.readInt16LE(idx);
        const s1 = pcmBuf.readInt16LE(idx + 2);
        const s2 = pcmBuf.readInt16LE(idx + 4);
        const avg = Math.round((s0 + s1 + s2) / 3);
        out[i] = linearToMulaw(avg);
    }
    return out;
}

function getGeminiVoiceForUser(user) {
    const isEn = user?.settings?.language !== "he";
    const pref = isEn ? user?.settings?.english_voice : user?.settings?.hebrew_voice;
    if (pref && (pref.includes("Christopher") || pref.includes("Avri"))) return "Puck";
    return "Aoede";
}

/**
 * Attach Twilio Media Stream WebSocket endpoint at `/media-stream`
 */
export function attachMediaStreamServer(httpServer) {
    const wss = new WebSocketServer({ noServer: true });

    httpServer.on("upgrade", (req, socket, head) => {
        const reqPath = (req.url || "").split("?")[0];
        if (reqPath !== "/media-stream") {
            socket.destroy();
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit("connection", ws, req);
        });
    });

    wss.on("connection", async (twilioWs, req) => {
        const params = new URL(req.url, "http://localhost").searchParams;
        const callerParam = params.get("caller") || "";
        const callSidParam = params.get("callSid") || "";

        let streamSid = null;
        let callSid = callSidParam;
        let geminiWs = null;
        let geminiReady = false;
        let callerExited = false;
        const mulawState = { prevSample: 0 };
        const pendingAudioFrames = [];

        console.log(`[LiveCall] 🔌 Twilio Media Stream connected (CallSid=${callSid || "?"})`);

        let user = null;
        try {
            user = callerParam ? await getUser(callerParam) : null;
        } catch (_) {}
        const isEn = user?.settings?.language !== "he";
        const voiceName = getGeminiVoiceForUser(user);

        if (CONFIG.GEMINI_KEYS.length === 0) {
            recordFailure("LIVE_CALL", "No GEMINI_API_KEY configured", { callSid });
            try { twilioWs.close(); } catch (_) {}
            return;
        }

        let attemptIdx = 0;
        const discoveredLive = await discoverLiveBidiModels().catch(() => []);
        const modelsToTry = Array.from(new Set([...discoveredLive, ...LIVE_MODELS]));
        const combos = [];
        for (const key of CONFIG.GEMINI_KEYS) {
            for (const model of modelsToTry) {
                combos.push({ key, model });
            }
        }

        const connectGemini = () => {
            if (twilioWs.readyState !== WebSocket.OPEN) return;
            if (attemptIdx >= combos.length) {
                console.error(`[LiveCall] ❌ All Gemini Live API models/keys failed for CallSid=${callSid}`);
                recordFailure("LIVE_CALL", "All Gemini Live API endpoints failed", { callSid });
                try { twilioWs.close(); } catch (_) {}
                return;
            }

            const { key, model } = combos[attemptIdx++];
            const geminiUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${key}`;
            let openedReady = false;
            console.log(`[LiveCall] 🤖 Connecting Gemini Live (${model}, try ${attemptIdx}/${combos.length})...`);

            geminiWs = new WebSocket(geminiUrl);

            geminiWs.on("open", () => {
                const systemPrompt = isEn
                    ? "You are Voice OS in live real-time phone call mode. Speak naturally, warmly, and concisely (1-3 sentences unless asked for detail). Match whichever language (English or Hebrew) the caller speaks."
                    : "אתה Voice OS במצב שיחה חיה בזמן אמת בטלפון. דבר בטבעיות, באדיבות ובקצרה (1 עד 3 משפטים אלא אם התבקשת להרחיב), והתאם את שפתך לשפת המתקשר (עברית או אנגלית).";

                geminiWs.send(JSON.stringify({
                    setup: {
                        model,
                        generationConfig: {
                            responseModalities: ["AUDIO"],
                            speechConfig: {
                                voiceConfig: {
                                    prebuiltVoiceConfig: { voiceName }
                                }
                            }
                        },
                        systemInstruction: {
                            parts: [{ text: systemPrompt }]
                        }
                    }
                }));
            });

            geminiWs.on("message", (raw) => {
                try {
                    const msg = JSON.parse(raw.toString("utf8"));

                    if (msg.setupComplete) {
                        openedReady = true;
                        geminiReady = true;
                        console.log(`[LiveCall] ✅ Gemini Live session ready (${model}) for CallSid=${callSid}`);
                        // Prompt AI to greet caller briefly once audio path is up
                        geminiWs.send(JSON.stringify({
                            clientContent: {
                                turns: [{
                                    role: "user",
                                    parts: [{ text: isEn ? "Greet me briefly in one warm sentence and ask how you can help." : "ברך אותי בקצרה במשפט חם ושאל במה אפשר לעזור." }]
                                }],
                                turnComplete: true
                            }
                        }));
                        while (pendingAudioFrames.length > 0 && geminiWs.readyState === WebSocket.OPEN) {
                            const chunk = pendingAudioFrames.shift();
                            geminiWs.send(chunk);
                        }
                        return;
                    }

                    if (msg.serverContent?.interrupted && streamSid && twilioWs.readyState === WebSocket.OPEN) {
                        // True barge-in: immediately clear buffered AI speech in Twilio
                        twilioWs.send(JSON.stringify({ event: "clear", streamSid }));
                    }

                    const parts = msg.serverContent?.modelTurn?.parts || [];
                    for (const part of parts) {
                        const b64 = part.inlineData?.data;
                        const mime = part.inlineData?.mimeType || "";
                        if (b64 && mime.includes("pcm") && streamSid && twilioWs.readyState === WebSocket.OPEN) {
                            const pcm24 = Buffer.from(b64, "base64");
                            const mulawOut = pcm24kToMulaw8k(pcm24);
                            for (let off = 0; off < mulawOut.length; off += 160) {
                                const frame = mulawOut.subarray(off, off + 160);
                                if (frame.length > 0) {
                                    twilioWs.send(JSON.stringify({
                                        event: "media",
                                        streamSid,
                                        media: { payload: frame.toString("base64") }
                                    }));
                                }
                            }
                        }
                    }
                } catch (_) {}
            });

            geminiWs.on("error", (err) => {
                console.warn(`[LiveCall] ⚠️ Gemini Live socket error (${model}):`, err.message);
            });

            geminiWs.on("close", (code) => {
                geminiReady = false;
                if (callerExited) return;
                if (!openedReady && twilioWs.readyState === WebSocket.OPEN) {
                    console.warn(`[LiveCall] 🔄 Model ${model} closed (${code}) before setupComplete; trying next fallback...`);
                    connectGemini();
                } else if (twilioWs.readyState === WebSocket.OPEN) {
                    console.log(`[LiveCall] 📴 Gemini Live closed (${code}), ending stream cleanly.`);
                    try { twilioWs.close(); } catch (_) {}
                }
            });
        };

        connectGemini();

        twilioWs.on("message", (raw) => {
            try {
                const evt = JSON.parse(raw.toString("utf8"));
                if (evt.event === "start") {
                    streamSid = evt.start?.streamSid || streamSid;
                    callSid = evt.start?.callSid || callSid;
                    console.log(`[LiveCall] 🎙️ Stream started: streamSid=${streamSid} callSid=${callSid}`);
                } else if (evt.event === "media" && evt.media?.payload) {
                    const mulawBuf = Buffer.from(evt.media.payload, "base64");
                    const pcm16 = mulaw8kToPcm16k(mulawBuf, mulawState);
                    const payload = JSON.stringify({
                        realtimeInput: {
                            mediaChunks: [{
                                mimeType: "audio/pcm;rate=16000",
                                data: pcm16.toString("base64")
                            }]
                        }
                    });
                    if (geminiReady && geminiWs?.readyState === WebSocket.OPEN) {
                        geminiWs.send(payload);
                    } else {
                        pendingAudioFrames.push(payload);
                        if (pendingAudioFrames.length > 25) pendingAudioFrames.shift();
                    }
                } else if (evt.event === "dtmf") {
                    const d = evt.dtmf?.digit;
                    if (d === "*" || d === "#") {
                        console.log(`[LiveCall] 🔘 Caller pressed "${d}" to exit Live Call (CallSid=${callSid})`);
                        callerExited = true;
                        if (callSid) {
                            liveExitTargets.set(callSid, d === "#" ? "/voice-command" : "/chat/menu");
                        }
                        try { if (geminiWs) geminiWs.close(); } catch (_) {}
                        try { twilioWs.close(); } catch (_) {}
                    }
                } else if (evt.event === "stop") {
                    callerExited = true;
                    console.log(`[LiveCall] 🛑 Twilio stream stopped (CallSid=${callSid})`);
                    try { if (geminiWs) geminiWs.close(); } catch (_) {}
                }
            } catch (_) {}
        });

        twilioWs.on("close", () => {
            callerExited = true;
            try { if (geminiWs) geminiWs.close(); } catch (_) {}
        });
    });
}
