// ==============================================================================
// Pure Node.js Edge TTS Engine (Zero Python, Zero Docker, Zero Twilio <Say>)
// Uses Microsoft Edge Neural Read-Aloud WebSocket Protocol directly in Node 20+
// ==============================================================================
import crypto from "crypto";

const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const ENDPOINTS = [
    "wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1",
    "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1"
];
const VERSION_MS_GEC = "1-155.0.4283.45";

function token32() {
    const bytes = crypto.randomBytes(16);
    return Array.from(bytes)
        .map(b => b.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase();
}

async function generateSecMsGec(token) {
    // Windows ticks: seconds since 1601-01-01 + 11644473600
    const ticks = Math.floor(Date.now() / 1000) + 11644473600;
    const rounded = ticks - (ticks % 300);
    const windowsTicks = rounded * 10_000_000;
    const data = new TextEncoder().encode(`${windowsTicks}${token}`);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(hashBuffer))
        .map(b => b.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase();
}

function escapeXML(text) {
    return (text || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

// Concurrency limiter so prompt warmups don't trigger upstream socket drops
let activeSockets = 0;
const MAX_CONCURRENT_SOCKETS = 3;
const queue = [];

function acquireSlot() {
    if (activeSockets < MAX_CONCURRENT_SOCKETS) {
        activeSockets++;
        return Promise.resolve();
    }
    return new Promise(resolve => queue.push(resolve));
}

function releaseSlot() {
    activeSockets--;
    if (queue.length > 0) {
        activeSockets++;
        const next = queue.shift();
        next();
    }
}

/**
 * Synthesizes text to MP3 Buffer using pure Node.js Edge TTS
 * @param {string} text - The text to speak
 * @param {string} voice - Microsoft Edge voice (e.g. 'en-US-JennyNeural', 'he-IL-HilaNeural')
 * @param {string} rate - Speed rate (e.g. '+0%', '+20%')
 * @returns {Promise<Buffer>} MP3 audio buffer
 */
export async function synthesizeEdgeTTS(text, voice = "en-US-JennyNeural", rate = "+0%") {
    const cleanText = (text || "").trim();
    if (!cleanText) throw new Error("Empty text provided for TTS");

    await acquireSlot();

    try {
        let lastError = null;

        for (let attempt = 1; attempt <= 3; attempt++) {
            for (const endpoint of ENDPOINTS) {
                try {
                    const result = await new Promise(async (resolve, reject) => {
                        const connectionId = token32();
                        const requestId = token32();
                        const secMsGec = await generateSecMsGec(TRUSTED_CLIENT_TOKEN);
                        const isBing = endpoint.includes("bing.com");
                        const url = isBing
                            ? `${endpoint}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${VERSION_MS_GEC}&ConnectionId=${connectionId}`
                            : `${endpoint}?Ocp-Apim-Subscription-Key=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${VERSION_MS_GEC}&ConnectionId=${connectionId}`;

                        const timestamp = new Date().toISOString();
                        const configMessage = `X-Timestamp:${timestamp}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
                            JSON.stringify({
                                context: {
                                    synthesis: {
                                        audio: {
                                            metadataoptions: { sentenceBoundaryEnabled: false, wordBoundaryEnabled: false },
                                            outputFormat: "audio-24khz-48kbitrate-mono-mp3"
                                        }
                                    }
                                }
                            });

                        const ssmlLang = /^[a-z]{2}-[A-Z]{2}/i.test(voice) ? voice.slice(0, 5) : "en-US";
                        const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${ssmlLang}"><voice name="${voice}"><prosody pitch="+0Hz" rate="${rate}" volume="+0%">${escapeXML(cleanText)}</prosody></voice></speak>`;
                        const ssmlMessage = `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${timestamp}\r\nPath:ssml\r\n\r\n${ssml}`;

                        const audioChunks = [];
                        let finished = false;

                        const ws = new WebSocket(url, {
                            headers: {
                                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36 Edg/155.0.0.0",
                                "Pragma": "no-cache",
                                "Cache-Control": "no-cache",
                                "Cookie": `MUID=${token32()}`,
                                "Origin": "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold"
                            }
                        });
                        ws.binaryType = "arraybuffer";

                        const timer = setTimeout(() => {
                            if (!finished) {
                                finished = true;
                                try { ws.close(); } catch (_) {}
                                reject(new Error("WebSocket timeout (8s)"));
                            }
                        }, 8000);

                        ws.onopen = () => {
                            ws.send(configMessage);
                            ws.send(ssmlMessage);
                        };

                        ws.onmessage = (event) => {
                            if (finished) return;
                            if (typeof event.data === "string") {
                                if (event.data.includes("Path:turn.end")) {
                                    finished = true;
                                    clearTimeout(timer);
                                    try { ws.close(); } catch (_) {}
                                    if (audioChunks.length > 0) {
                                        resolve(Buffer.concat(audioChunks));
                                    } else {
                                        reject(new Error("Empty audio stream received"));
                                    }
                                }
                            } else {
                                const data = new Uint8Array(event.data);
                                if (data.length >= 2) {
                                    const headerLen = (data[0] << 8) | data[1];
                                    const headerText = new TextDecoder().decode(data.subarray(2, 2 + headerLen));
                                    if (headerText.includes("Path:audio")) {
                                        audioChunks.push(Buffer.from(data.subarray(2 + headerLen)));
                                    }
                                }
                            }
                        };

                        ws.onerror = (e) => {
                            if (!finished) {
                                finished = true;
                                clearTimeout(timer);
                                reject(new Error(e.message || "Connection error"));
                            }
                        };

                        ws.onclose = () => {
                            if (!finished) {
                                finished = true;
                                clearTimeout(timer);
                                if (audioChunks.length > 0) {
                                    resolve(Buffer.concat(audioChunks));
                                } else {
                                    reject(new Error("Closed without audio"));
                                }
                            }
                        };
                    });

                    if (result && result.length > 100) {
                        return result;
                    }
                } catch (err) {
                    lastError = err;
                }
            }
            // Exponential jitter delay between retries
            await new Promise(r => setTimeout(r, 150 * attempt));
        }

        throw lastError || new Error(`Pure Node Edge TTS failed for voice ${voice}`);
    } finally {
        releaseSlot();
    }
}
