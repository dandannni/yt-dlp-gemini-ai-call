import { spawn, execFile } from "child_process";
import { Readable } from "stream";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import twilio from "twilio";
import { CONFIG, resolveSafeFilePath } from "../config.js";
import { gatherPlayOrSay, playMessage, getUserTtsOptions } from "./tts.js";
import { resolveDirectAudioUrl } from "./podcasts.js";
import { getSimilarSongs, transcribeAudio } from "./gemini.js";
import {
    saveLikedSong,
    addToPlaylist,
    getUser,
    savePodcastProgress,
    clearPodcastProgress,
    savePodcastClip,
    updateUserSettings,
    saveLastSong,
    clearLastSong
} from "../db.js";
import { recordFailure, trackOutboundBytes } from "./logger.js";
import { planSongPlayback, isPastSongEnd } from "./songStream.js";
import { ffmpegProxyArgs, warpFetch } from "./warp.js";

const VoiceResponse = twilio.twiml.VoiceResponse;
// Random per-process fallback so tokens cannot be forged with a known string if TWILIO_AUTH_TOKEN is unset
const STREAM_SECRET = CONFIG.TWILIO_AUTH_TOKEN || crypto.randomBytes(32).toString("hex");
const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// Podcast chunks: 60s for uncached first/seek play (~4.5s encode on Render free CPU)
// and 120s for background-prewarmed chunks (~300KB served instantly with Content-Length + Range)
const PODCAST_COLD_CHUNK_SECONDS = 60;
const PODCAST_WARM_CHUNK_SECONDS = 120;
const CHUNK_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CHUNK_CACHE = 8;
const renderedChunkCache = new Map();     // key -> { buffer, capped, timestamp }
const inFlightChunkRenders = new Map();   // key -> Promise<{ buffer, capped }>
let silentMp3BufferPromise = null;

const PODCAST_SPEEDS = [1.0, 1.25, 1.5, 2.0];

function normalizePodcastSpeed(val) {
    const num = Math.round((parseFloat(val) || 1.0) * 100) / 100;
    return PODCAST_SPEEDS.includes(num) ? num : 1.0;
}

function buildAudioFilter(volume, speed) {
    const filters = [];
    if (Math.abs(volume - 1.0) >= 0.05) filters.push(`volume=${volume}`);
    if (Math.abs(speed - 1.0) >= 0.05) filters.push(`atempo=${speed}`);
    return filters.length > 0 ? filters.join(",") : null;
}

function getChunkCacheKey(url, offset, volume, dur, speed = 1.0) {
    const cleanVol = (Math.round((parseFloat(volume) || 1.0) * 100) / 100).toFixed(2);
    const cleanSpd = normalizePodcastSpeed(speed).toFixed(2);
    const cleanOff = Math.round(Math.max(0, parseFloat(offset) || 0));
    return `${url}|${cleanOff}|${cleanVol}|${cleanSpd}|${dur}`;
}

function getSilentMp3Buffer() {
    if (!silentMp3BufferPromise) {
        silentMp3BufferPromise = new Promise((resolve) => {
            execFile(
                "ffmpeg",
                ["-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "0.3", "-c:a", "libmp3lame", "-compression_level", "9", "-b:a", "16k", "-f", "mp3", "pipe:1"],
                { encoding: "buffer", maxBuffer: 64 * 1024, timeout: 5000 },
                (err, stdout) => {
                    resolve(!err && stdout && stdout.length > 0 ? stdout : Buffer.alloc(0));
                }
            );
        });
    }
    return silentMp3BufferPromise;
}

function setCachedChunk(key, value) {
    if (renderedChunkCache.has(key)) {
        renderedChunkCache.delete(key);
    }
    renderedChunkCache.set(key, { ...value, timestamp: Date.now() });
    while (renderedChunkCache.size > MAX_CHUNK_CACHE) {
        const oldestKey = renderedChunkCache.keys().next().value;
        renderedChunkCache.delete(oldestKey);
    }
}

export function hasReadyPodcastChunk(url, offset = 0, volume = 1.0, dur = PODCAST_WARM_CHUNK_SECONDS, speed = 1.0) {
    const key = getChunkCacheKey(url, offset, volume, dur, speed);
    const cached = renderedChunkCache.get(key);
    if (!cached) return false;
    if (Date.now() - cached.timestamp >= CHUNK_CACHE_TTL_MS) {
        renderedChunkCache.delete(key);
        return false;
    }
    return true;
}

/**
 * Renders a fixed-duration podcast MP3 chunk cleanly into a Buffer so /stream-audio
 * serves exact Content-Length & Range 206 instead of timing out Twilio's proxy after 30s.
 */
async function renderAudioChunkToBuffer(streamSource, offset, volume, dur, callSid = "prewarm", speed = 1.0) {
    const t0 = Date.now();
    const audioBitrate = "20k";
    const cleanSpeed = normalizePodcastSpeed(speed);
    const audioFilter = buildAudioFilter(volume, cleanSpeed);
    const capMinBytes = dur * 1600; // below this means source reached true episode EOF

    const runFfmpegOnStream = (useNodePipe) => new Promise(async (resolve, reject) => {
        const abortCtrl = new AbortController();
        let child = null;
        let nodeReadable = null;
        let settled = false;
        const outChunks = [];
        let stderrBuf = "";

        const timeoutMs = dur > 90 ? 40000 : 20000;
        const finishErr = (msg) => {
            if (settled) return;
            settled = true;
            clearTimeout(hardTimer);
            try { if (nodeReadable) nodeReadable.destroy(); } catch (_) {}
            try { abortCtrl.abort(); } catch (_) {}
            try { if (child) child.kill("SIGKILL"); } catch (_) {}
            reject(new Error(msg));
        };

        const hardTimer = setTimeout(() => {
            finishErr(`FFmpeg chunk timeout after ${Math.round(timeoutMs / 1000)}s (off=${offset}s, dur=${dur}s)`);
        }, timeoutMs);

        let ffArgs = [];
        if (useNodePipe) {
            try {
                const remoteRes = await warpFetch(streamSource, {
                    headers: { "User-Agent": CHROME_UA, "Accept": "*/*" },
                    redirect: "follow",
                    signal: abortCtrl.signal
                });
                if (!remoteRes.ok || !remoteRes.body) {
                    return finishErr(`Upstream HTTP ${remoteRes.status}`);
                }
                ffArgs.push("-probesize", "524288", "-analyzeduration", "2000000", "-i", "pipe:0");
                if (audioFilter) ffArgs.push("-filter:a", audioFilter);
                ffArgs.push("-t", String(dur), "-vn", "-map", "0:a:0", "-c:a", "libmp3lame", "-compression_level", "9", "-b:a", audioBitrate, "-ac", "1", "-ar", "16000", "-f", "mp3", "pipe:1");

                child = spawn("ffmpeg", ffArgs);
                child.stdin.on("error", () => {});
                nodeReadable = Readable.fromWeb(remoteRes.body);
                nodeReadable.on("error", () => {});
                nodeReadable.pipe(child.stdin);
            } catch (fetchErr) {
                return finishErr(fetchErr.message);
            }
        } else {
            ffArgs.push(
                "-user_agent", CHROME_UA,
                "-rw_timeout", "10000000",
                "-probesize", "524288",
                "-analyzeduration", "2000000",
                ...ffmpegProxyArgs(streamSource)
            );
            if (offset > 0) ffArgs.push("-ss", String(offset));
            ffArgs.push("-i", streamSource);
            if (audioFilter) ffArgs.push("-filter:a", audioFilter);
            ffArgs.push("-t", String(dur), "-vn", "-map", "0:a:0", "-c:a", "libmp3lame", "-compression_level", "9", "-b:a", audioBitrate, "-ac", "1", "-ar", "16000", "-f", "mp3", "pipe:1");
            child = spawn("ffmpeg", ffArgs);
        }

        child.stdout.on("data", (d) => outChunks.push(d));
        child.stderr.on("data", (d) => {
            if (stderrBuf.length < 1024) stderrBuf += d.toString();
        });
        child.on("error", (e) => finishErr(`FFmpeg spawn error: ${e.message}`));
        child.on("close", (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(hardTimer);
            try { if (nodeReadable) nodeReadable.destroy(); } catch (_) {}
            try { abortCtrl.abort(); } catch (_) {}
            const buffer = Buffer.concat(outChunks);
            if (code !== 0 && code !== null && buffer.length < 500) {
                return reject(new Error(`FFmpeg exited ${code}: ${stderrBuf.slice(-180)}`));
            }
            const capped = buffer.length >= capMinBytes;
            console.log(`[Stream] ✅ Rendered chunk off=${offset}s dur=${dur}s spd=${cleanSpeed}x -> ${buffer.length}B in ${Date.now() - t0}ms (capped=${capped}, pipe=${useNodePipe}, call=${callSid})`);
            resolve({ buffer, capped });
        });
    });

    try {
        return await runFfmpegOnStream(offset === 0);
    } catch (err) {
        if (offset === 0) {
            console.warn(`[Stream] ⚠️ Node-pipe render failed (${err.message}), retrying direct FFmpeg input...`);
            return await runFfmpegOnStream(false);
        }
        throw err;
    }
}

export async function getOrRenderPodcastChunk(rawUrl, offset = 0, volume = 1.0, dur = PODCAST_COLD_CHUNK_SECONDS, callSid = "unknown", speed = 1.0) {
    const streamSource = await resolveDirectAudioUrl(rawUrl);
    const cleanSpeed = normalizePodcastSpeed(speed);
    const key = getChunkCacheKey(streamSource, offset, volume, dur, cleanSpeed);

    const cached = renderedChunkCache.get(key);
    if (cached && (Date.now() - cached.timestamp < CHUNK_CACHE_TTL_MS)) {
        return { buffer: cached.buffer, capped: cached.capped, cacheStatus: "HIT", streamSource };
    }

    if (inFlightChunkRenders.has(key)) {
        const joined = await inFlightChunkRenders.get(key);
        return { ...joined, cacheStatus: "JOINED", streamSource };
    }

    console.log(`[Stream] ⚙️ Rendering podcast chunk (cache=MISS) off=${offset}s dur=${dur}s vol=${volume} spd=${cleanSpeed}x call=${callSid}`);
    const renderPromise = renderAudioChunkToBuffer(streamSource, offset, volume, dur, callSid, cleanSpeed)
        .then(async (res) => {
            if (res.buffer.length < 400) {
                const silentBuf = await getSilentMp3Buffer();
                return { buffer: silentBuf, capped: false };
            }
            setCachedChunk(key, res);
            return res;
        })
        .finally(() => {
            inFlightChunkRenders.delete(key);
        });

    inFlightChunkRenders.set(key, renderPromise);
    const rendered = await renderPromise;
    return { ...rendered, cacheStatus: "MISS", streamSource };
}

export function prewarmPodcastChunk(rawUrl, offset = 0, volume = 1.0, dur = PODCAST_COLD_CHUNK_SECONDS, speed = 1.0) {
    if (!rawUrl || (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://"))) return;
    if (inFlightChunkRenders.size >= 2) return;
    resolveDirectAudioUrl(rawUrl)
        .then((resolved) => {
            if (hasReadyPodcastChunk(resolved, offset, volume, dur, speed)) return;
            const key = getChunkCacheKey(resolved, offset, volume, dur, speed);
            if (inFlightChunkRenders.has(key)) return;
            console.log(`[Stream] 🔥 Prewarm START off=${offset}s dur=${dur}s spd=${speed}x -> ${resolved.slice(0, 70)}`);
            return getOrRenderPodcastChunk(resolved, offset, volume, dur, "prewarm", speed);
        })
        .catch((err) => {
            console.warn(`[Stream] ⚠️ Prewarm failed (non-fatal) off=${offset}s:`, err.message);
        });
}

function sendBufferWithRange(req, res, buffer) {
    const totalSize = buffer.length;
    const range = req.headers.range;
    if (range) {
        const parts = range.replace(/bytes=/, "").split("-");
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? Math.min(parseInt(parts[1], 10), totalSize - 1) : totalSize - 1;
        if (isNaN(start) || start < 0 || start >= totalSize || end < start) {
            res.setHeader("Content-Range", `bytes */${totalSize}`);
            return res.status(416).end();
        }
        const slice = buffer.subarray(start, end + 1);
        res.writeHead(206, {
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Accept-Ranges": "bytes",
            "Content-Length": slice.length,
            "Content-Type": "audio/mpeg",
            "Cache-Control": "private, max-age=300"
        });
        trackOutboundBytes(slice.length);
        return res.end(slice);
    }

    res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Content-Length": totalSize,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=300"
    });
    trackOutboundBytes(totalSize);
    return res.end(buffer);
}

export function generateStreamToken(callSid, timestamp = Date.now()) {
    const payload = `${callSid}:${timestamp}`;
    const hmac = crypto.createHmac("sha256", STREAM_SECRET).update(payload).digest("hex").slice(0, 16);
    return `${timestamp}.${hmac}`;
}

export function verifyStreamToken(callSid, token) {
    if (!token || !callSid) return false;
    const [timestampStr, providedHmac] = token.split(".");
    const timestamp = parseInt(timestampStr);
    if (!timestamp || isNaN(timestamp)) return false;

    // Token valid for 2 hours (covers any active call session)
    if (Date.now() - timestamp > 2 * 60 * 60 * 1000) return false;

    const payload = `${callSid}:${timestamp}`;
    const expectedHmac = crypto.createHmac("sha256", STREAM_SECRET).update(payload).digest("hex").slice(0, 16);
    return expectedHmac === providedHmac;
}

// Active playback sessions map: callSid -> state object
export const playerSessions = new Map();

export function getPlayerSession(callSid) {
    if (!playerSessions.has(callSid)) {
        playerSessions.set(callSid, {
            type: "music", // 'music' | 'podcast'
            title: "",
            query: "",
            fileUrl: "",
            offset: 0,
            startTime: Date.now(),
            isPaused: false,
            isPlaying: false, // true only while audio is actually streaming to the caller
            songFinished: false,
            volume: 1.0,
            returnUrl: `${CONFIG.BASE_URL}/twiml`,
            playlist: null,
            speed: null,
            lastChunkCapped: false,
            lastChunkStartOffset: 0,
            lastChunkDuration: PODCAST_COLD_CHUNK_SECONDS,
            episodeKey: null,
            podcastId: null,
            podcastTitle: "",
            feedUrl: ""
        });
    }
    return playerSessions.get(callSid);
}

function getLiveOffset(session) {
    const mult = session.type === "podcast" ? (session.speed || 1.0) : 1.0;
    const elapsed = session.isPlaying && !session.isPaused && session.startTime
        ? ((Date.now() - session.startTime) / 1000) * mult
        : 0;
    return Math.max(0, (session.offset || 0) + elapsed);
}

function rememberSong(phone, session, offset) {
    if (!phone || session.type !== "music" || session.songFinished) return Promise.resolve(null);
    const title = session.title || session.query;
    if (!title || !session.fileUrl) return Promise.resolve(null);
    return saveLastSong(phone, {
        title,
        fileUrl: session.fileUrl,
        offset,
        playlist: session.playlist
    }).catch(() => null);
}

/**
 * Persists the caller's current song or podcast position (used on hangup and before voice commands)
 * so "continue where I left off" can pick it up on the next call.
 */
export async function saveActivePlaybackProgress(callSid, phone, explicitOffset = null) {
    const session = playerSessions.get(callSid);
    if (!session || !phone) return;
    const offsetSec = (explicitOffset === null || explicitOffset === undefined) ? getLiveOffset(session) : explicitOffset;
    if (session.type === "music") {
        await rememberSong(phone, session, offsetSec);
        return;
    }
    if (session.type !== "podcast" || !session.episodeKey) return;
    if (offsetSec >= 10) {
        await savePodcastProgress(phone, session.episodeKey, offsetSec, {
            title: session.title,
            podcastTitle: session.podcastTitle,
            audioUrl: session.fileUrl,
            podcastId: session.podcastId,
            feedUrl: session.feedUrl
        });
    }
}

// Backward-compatible name
export const saveActivePodcastProgress = saveActivePlaybackProgress;

/**
 * When a caller rings back, flush any playback still marked live from their previous (dropped) call.
 * Covers dropped calls even when Twilio's status callback is not configured.
 */
export async function flushStalePlaybackForCaller(phone, currentCallSid) {
    if (!phone) return;
    const jobs = [];
    for (const [sid, session] of playerSessions.entries()) {
        if (sid === currentCallSid || session.phone !== phone || !session.isPlaying) continue;
        jobs.push(
            saveActivePlaybackProgress(sid, phone)
                .catch(() => {})
                .finally(() => { session.isPlaying = false; })
        );
    }
    if (jobs.length > 0) await Promise.all(jobs);
}

/**
 * Handle HTTP Streaming of Audio with exact FFmpeg offset, volume, and clean presentation timestamps
 */
export async function handleStreamAudio(req, res) {
    const reqStart = Date.now();
    const fileUrl = req.query.url;
    const callSid = req.query.callSid;
    const token = req.query.token;
    const offset = Math.max(0, parseFloat(req.query.offset) || 0);
    const volume = Math.max(0.1, parseFloat(req.query.volume) || 1.0);
    const speed = normalizePodcastSpeed(req.query.speed || 1.0);
    const reqDur = Math.min(300, Math.max(15, parseInt(req.query.dur, 10) || PODCAST_COLD_CHUNK_SECONDS));

    if (!fileUrl) {
        return res.status(400).send("Missing audio url");
    }

    // Security Whitelist & Token Verification
    const isTokenValid = verifyStreamToken(callSid, token);
    const session = callSid ? playerSessions.get(callSid) : null;

    if (!isTokenValid || !session) {
        console.warn(`[Security] 🚫 Blocked unauthorized stream attempt: IP ${req.ip || "unknown"}`);
        recordFailure("STREAM_403", "Unauthorized or expired stream session", { callSid, path: req.originalUrl, status: 403 });
        return res.status(403).send("403 Forbidden: Audio is strictly accessible via active whitelisted phone calls.");
    }

    session.lastChunkCapped = false;
    session.lastChunkStartOffset = offset;
    session.lastChunkDuration = reqDur;

    // Resolve local file if URL points to our own audio storage
    let localFilePath = null;
    if (fileUrl.includes("/audio/") || fileUrl.includes("/music/") || fileUrl.includes("/tracks/")) {
        const parts = fileUrl.split("/audio/")[1] || fileUrl.split("/music/")[1] || fileUrl.split("/tracks/")[1];
        if (parts) {
            let cleanPart = parts.split("?")[0];
            try { cleanPart = decodeURIComponent(cleanPart); } catch (_) {}
            const candidate1 = resolveSafeFilePath(CONFIG.DOWNLOAD_DIR, cleanPart);
            const candidate2 = resolveSafeFilePath("public/tracks", cleanPart);
            const candidate3 = resolveSafeFilePath("public", cleanPart);
            if (!candidate1 || !candidate2 || !candidate3) {
                // Unsafe file name (path traversal attempt): ignore local lookup
            } else if (fs.existsSync(candidate1)) {
                localFilePath = candidate1;
            } else if (fs.existsSync(candidate2)) {
                localFilePath = candidate2;
            } else if (fs.existsSync(candidate3)) {
                localFilePath = candidate3;
            } else if (cleanPart.endsWith(".mp3")) {
                const { ensureTrackCachedOnDisk } = await import("../db.js");
                localFilePath = await ensureTrackCachedOnDisk(cleanPart);
            }
        }
    }

    // Fast, buffered chunk engine for ALL remote podcast streams (guarantees Content-Length + Range + zero 30s timeout!)
    if (!localFilePath && session.type === "podcast") {
        try {
            const { buffer, capped, cacheStatus } = await getOrRenderPodcastChunk(fileUrl, offset, volume, reqDur, callSid, speed);
            session.lastChunkCapped = capped;
            if (!res.writableEnded && !req.destroyed) {
                console.log(`[Stream] 🎧 Serving podcast chunk off=${offset}s dur=${reqDur}s spd=${speed}x size=${buffer.length}B cache=${cacheStatus} in ${Date.now() - reqStart}ms (call=${callSid})`);
                return sendBufferWithRange(req, res, buffer);
            }
            console.warn(`[Stream] ⚠️ Client disconnected before buffered chunk could be sent (${Date.now() - reqStart}ms)`);
            recordFailure("STREAM_TIMEOUT_ABORT", `Twilio aborted before chunk finished after ${Date.now() - reqStart}ms`, { callSid, path: req.originalUrl });
            return;
        } catch (err) {
            console.error(`[Stream] ❌ Podcast chunk render failed (${Date.now() - reqStart}ms):`, err.message);
            recordFailure("STREAM_PODCAST_ERR", err.message, { callSid, path: req.originalUrl, status: 502, detail: fileUrl.slice(0, 100) });
            if (!res.headersSent) {
                return res.status(502).send(`Podcast stream error: ${err.message}`);
            }
            return res.end();
        }
    }

    let streamSource = fileUrl;
    if (!localFilePath && (fileUrl.startsWith("http://") || fileUrl.startsWith("https://"))) {
        streamSource = await resolveDirectAudioUrl(fileUrl);
    }

    const audioBitrate = session.type === "podcast" ? "20k" : "24k";

    // Strict Anti-Cache Headers for dynamic offset/volume FFmpeg streams
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("Transfer-Encoding", "chunked");
    if (typeof res.flushHeaders === "function") {
        res.flushHeaders();
    }

    let ffmpegArgs = [];
    if (localFilePath) {
        ffmpegArgs.push("-probesize", "524288", "-analyzeduration", "1000000");
        if (offset > 0) ffmpegArgs.push("-ss", offset.toString());
        ffmpegArgs.push("-i", localFilePath);
    } else {
        ffmpegArgs.push(
            "-user_agent", CHROME_UA,
            "-rw_timeout", "10000000",
            "-probesize", "524288",
            "-analyzeduration", "2000000",
            "-reconnect", "1",
            "-reconnect_streamed", "1",
            "-reconnect_delay_max", "5",
            ...ffmpegProxyArgs(streamSource)
        );
        if (offset > 0) ffmpegArgs.push("-ss", offset.toString());
        ffmpegArgs.push("-i", streamSource);
    }

    const streamFilter = buildAudioFilter(volume, session.type === "podcast" ? speed : 1.0);
    if (streamFilter) {
        ffmpegArgs.push("-filter:a", streamFilter);
    }
    if (session.type === "podcast") {
        ffmpegArgs.push("-t", String(reqDur));
    }

    ffmpegArgs.push(
        "-vn",
        "-map", "0:a:0",
        "-c:a", "libmp3lame",
        "-compression_level", "9",
        "-b:a", audioBitrate,
        "-ac", "1",
        "-ar", "16000",
        "-f", "mp3",
        "pipe:1"
    );

    let bytesSent = 0;
    let clientAborted = false;
    let firstByteMs = null;
    console.log(`[Stream] ▶️ Live FFmpeg stream start (call=${callSid}, type=${session.type}, local=${Boolean(localFilePath)}, ua="${(req.get("user-agent") || "").slice(0, 60)}", range=${req.get("range") || "none"})`);
    const child = spawn("ffmpeg", ffmpegArgs);
    child.stdout.on("data", (chunk) => {
        if (firstByteMs === null) firstByteMs = Date.now() - reqStart;
        bytesSent += chunk.length;
        trackOutboundBytes(chunk.length);
    });
    child.stdout.pipe(res);

    let stderrBuf = "";
    child.stderr.on("data", (d) => {
        if (stderrBuf.length < 1024) stderrBuf += d.toString();
    });

    req.on("close", () => {
        if (!res.writableEnded) {
            clientAborted = true;
            const ms = Date.now() - reqStart;
            console.warn(`[Stream] ⚠️ Client aborted live FFmpeg stream after ${ms}ms (${bytesSent} bytes sent, first byte at ${firstByteMs ?? "never"}ms, ~${Math.round(bytesSent / 3000)}s of audio). FFmpeg said: ${stderrBuf.replace(/\s+/g, " ").slice(-300) || "(nothing)"}`);
            recordFailure("STREAM_ABORT", `Live stream closed early after ${ms}ms`, { callSid, path: req.originalUrl, detail: `bytes=${bytesSent}` });
        }
        try { child.kill("SIGKILL"); } catch (e) {}
    });

    child.on("close", (code) => {
        const ms = Date.now() - reqStart;
        if (bytesSent >= reqDur * 1600) {
            session.lastChunkCapped = true;
        }
        if (code !== 0 && code !== null && !clientAborted) {
            console.warn(`[Player] ⚠️ FFmpeg exited (${code}) in ${ms}ms: ${stderrBuf.slice(-200)}`);
            recordFailure("STREAM_FFMPEG", `FFmpeg stream exited (${code})`, { callSid, path: req.originalUrl, detail: stderrBuf.slice(-150) });
        } else {
            console.log(`[Stream] ✅ Direct stream completed ${bytesSent} bytes in ${ms}ms (call=${callSid})`);
        }
        try { res.end(); } catch (_) {}
    });

    child.on("error", (e) => {
        console.error("[Player] ❌ FFmpeg stream error:", e.message);
        recordFailure("STREAM_FFMPEG", e.message, { callSid, path: req.originalUrl });
        try { res.end(); } catch (_) {}
    });
}

/**
 * Twilio TwiML Player View
 */
export async function handlePlayerPlay(req, res) {
    const r = new VoiceResponse();
    const session = getPlayerSession(req.body.CallSid);
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    if (!session.fileUrl) {
        r.redirect(session.returnUrl || `${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }

    if (session.isPaused) {
        session.isPlaying = false;
        const pauseMsg = isEn ? "Paused. Press 5 to resume, or Star for menu." : "מושהה. לחץ 5 להמשך, או כוכבית לתפריט.";
        await gatherPlayOrSay(
            r,
            pauseMsg,
            `${CONFIG.BASE_URL}/player-action`,
            1,
            30,
            ttsOpts
        );
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    session.startTime = Date.now();
    session.isPlaying = true;
    session.phone = req.body.From || session.phone || null;
    session.songFinished = false;
    const cb = Date.now();
    const token = generateStreamToken(req.body.CallSid);
    const offset = Math.max(0, parseFloat(session.offset) || 0);
    const vol = parseFloat(session.volume) || 1.0;
    const speed = session.type === "podcast"
        ? normalizePodcastSpeed(session.speed || user.settings?.podcast_speed || 1.0)
        : 1.0;
    if (session.type === "podcast") session.speed = speed;

    // Fast Zero-FFmpeg Direct Path for pre-compressed local/GridFS tracks at offset=0 & volume=1.0
    let playUrl = `${CONFIG.BASE_URL}/stream-audio?url=${encodeURIComponent(session.fileUrl)}&callSid=${encodeURIComponent(req.body.CallSid)}&token=${token}&offset=${offset}&volume=${vol}&speed=${speed}&_cb=${cb}`;
    if (session.type === "podcast" && !session.fileUrl.includes("/audio/") && !session.fileUrl.includes("/tracks/")) {
        const resolvedSource = await resolveDirectAudioUrl(session.fileUrl);
        const dur = hasReadyPodcastChunk(resolvedSource, offset, vol, PODCAST_WARM_CHUNK_SECONDS, speed)
            ? PODCAST_WARM_CHUNK_SECONDS
            : PODCAST_COLD_CHUNK_SECONDS;
        session.lastChunkDuration = dur;
        playUrl = `${CONFIG.BASE_URL}/stream-audio?url=${encodeURIComponent(session.fileUrl)}&callSid=${encodeURIComponent(req.body.CallSid)}&token=${token}&offset=${offset}&volume=${vol}&speed=${speed}&dur=${dur}&_cb=${cb}`;
        // Pre-warm NEXT chunk (advancing by source duration = dur * speed)
        const nextSourceOffset = Math.round(offset + dur * speed);
        prewarmPodcastChunk(resolvedSource, nextSourceOffset, vol, PODCAST_WARM_CHUNK_SECONDS, speed);
    } else if (offset === 0 && Math.abs(vol - 1.0) < 0.05 && Math.abs(speed - 1.0) < 0.05 && (session.fileUrl.includes("/audio/") || session.fileUrl.includes("/tracks/"))) {
        const part = session.fileUrl.split("/audio/")[1] || session.fileUrl.split("/tracks/")[1];
        const cleanPart = part ? part.split("?")[0] : "";
        if (cleanPart && !cleanPart.startsWith("track_")) {
            playUrl = `${CONFIG.BASE_URL}/audio/${cleanPart}?callSid=${encodeURIComponent(req.body.CallSid)}&token=${token}`;
        }
    }

    // Songs: play what the background conversion has ready as one piece, served at once
    // (Twilio waits for a whole <Play> response before playing). If more is still converting,
    // /player-continue plays the next piece after this one. null = keep the old path above.
    let continueAt = null;
    if (session.type === "music") {
        try {
            const plan = await planSongPlayback({
                fileUrl: session.fileUrl,
                offset,
                volume: vol,
                callSid: req.body.CallSid,
                token,
                baseUrl: CONFIG.BASE_URL
            });
            if (plan?.finished) {
                // Seeked or continued to the very end of the song: finish as usual
                session.continueAt = null;
                r.redirect(`${CONFIG.BASE_URL}/player-post-finish`);
                return res.type("text/xml").send(r.toString());
            }
            if (plan) {
                playUrl = plan.url;
                continueAt = plan.continueAt;
                console.log(`[Player] 🧩 [Call: ${req.body.CallSid}] Song piece ${Math.round(offset)}s-${continueAt === null ? "end" : `${Math.round(continueAt)}s`} (${plan.mode})`);
            }
        } catch (err) {
            console.warn(`[Player] ⚠️ Piece plan failed, using the old stream path: ${err.message}`);
        }
    }
    session.continueAt = continueAt === null ? null : { fileUrl: session.fileUrl, at: continueAt };

    // Remember the song (and album/playlist) so a dropped call can resume it
    if (session.type === "music") {
        rememberSong(req.body.From, session, offset);
    }

    console.log(`[Player] ▶️ [Call: ${req.body.CallSid}] Playing: "${session.title || session.query}" from ${session.offset.toFixed(1)}s${session.type === "podcast" ? ` (dur=${session.lastChunkDuration}s spd=${speed}x)` : ""}`);

    // Periodically persist podcast progress on chunks / seeks so even sudden hangups retain resume bookmark
    if (session.type === "podcast" && session.episodeKey && req.body.From && offset >= 10) {
        savePodcastProgress(req.body.From, session.episodeKey, offset, {
            title: session.title,
            podcastTitle: session.podcastTitle,
            audioUrl: session.fileUrl,
            podcastId: session.podcastId,
            feedUrl: session.feedUrl
        }).catch(() => {});
    }

    const g = r.gather({
        input: "dtmf",
        numDigits: 1,
        finishOnKey: "",
        action: `${CONFIG.BASE_URL}/player-action`,
        method: "POST",
        timeout: 0
    });
    g.play(playUrl);

    if (continueAt !== null) {
        // The rest of the song is still converting: play it next, from where this piece ends
        r.redirect(`${CONFIG.BASE_URL}/player-continue`);
        return res.type("text/xml").send(r.toString());
    }

    const pl = session.playlist;
    const playlistContinues = session.type === "music" && pl?.tracks?.length > 0
        && ((pl.currentIndex || 0) + 1 < pl.tracks.length || pl.refillUrl);

    if (session.type === "podcast" || playlistContinues) {
        // Podcasts: defer prompt so chunks auto-continue. Playlists/AI DJ: go straight to the next song. to /player-post-finish so 20-minute chunks can seamlessly auto-continue
        r.redirect(`${CONFIG.BASE_URL}/player-post-finish`);
    } else {
        const finishMsg = isEn ? "Finished. Press 8 to save, or Star for menu." : "ההשמעה הסתיימה. לחץ 8 לשמירה, או כוכבית לתפריט.";
        await gatherPlayOrSay(
            r,
            finishMsg,
            `${CONFIG.BASE_URL}/player-post-finish`,
            1,
            5,
            ttsOpts
        );
        r.redirect(`${CONFIG.BASE_URL}/player-post-finish`);
    }

    res.type("text/xml").send(r.toString());
}

/**
 * The previous song piece finished playing and more of the song is converted: play from where it ended.
 */
export async function handlePlayerContinue(req, res) {
    const session = getPlayerSession(req.body.CallSid);
    const next = session.continueAt;
    session.continueAt = null;
    if (!next || next.fileUrl !== session.fileUrl || session.isPaused || isPastSongEnd(next.fileUrl, next.at)) {
        // Song over (the last piece ended exactly at the end) or something changed: finish as usual
        const r = new VoiceResponse();
        r.redirect(`${CONFIG.BASE_URL}/player-post-finish`);
        return res.type("text/xml").send(r.toString());
    }
    session.offset = next.at;
    return handlePlayerPlay(req, res);
}

/**
 * Twilio TwiML Player Action Handler (Keys 1, 3, 4, 5, 6, 2, 8, *)
 */
export async function handlePlayerAction(req, res) {
    const r = new VoiceResponse();
    const session = getPlayerSession(req.body.CallSid);
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const key = req.body.Digits;

    if (session.isPlaying && !session.isPaused && session.startTime) {
        const mult = session.type === "podcast" ? (session.speed || 1.0) : 1.0;
        const elapsed = ((Date.now() - session.startTime) / 1000) * mult;
        session.offset = Math.max(0, session.offset + elapsed);
    }
    // Audio stops while any key is handled; /player-play sets this back once playback restarts
    session.isPlaying = false;

    if (session.type === "music") {
        rememberSong(req.body.From, session, session.offset);
    }

    if (session.type === "podcast" && session.episodeKey && req.body.From && ["*", "#", "5", "1", "3", "4", "6", "0", "9"].includes(key)) {
        await savePodcastProgress(req.body.From, session.episodeKey, session.offset, {
            title: session.title,
            podcastTitle: session.podcastTitle,
            audioUrl: session.fileUrl,
            podcastId: session.podcastId,
            feedUrl: session.feedUrl
        });
    }

    if (key === "0" && session.type === "podcast") {
        const curSpd = normalizePodcastSpeed(session.speed || user.settings?.podcast_speed || 1.0);
        const nextIdx = (PODCAST_SPEEDS.indexOf(curSpd) + 1) % PODCAST_SPEEDS.length;
        const nextSpd = PODCAST_SPEEDS[nextIdx];
        session.speed = nextSpd;
        await updateUserSettings(req.body.From, { podcast_speed: nextSpd });
        const spdMsg = isEn ? `Speed ${nextSpd}x.` : `מהירות ${nextSpd}.`;
        await playMessage(r, spdMsg, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "9" && session.type === "podcast") {
        const caller = req.body.From;
        const clipOffset = Math.round(session.offset);
        const epTitle = session.title || session.podcastTitle || "Podcast";
        const rawUrl = session.fileUrl;
        const model = user.settings?.model;
        // Save immediate timestamp note, then enrich non-blocking in background with last 25s transcription
        await savePodcastClip(caller, epTitle, clipOffset, "");
        if (caller && rawUrl && !rawUrl.includes("/audio/") && !rawUrl.includes("/tracks/")) {
            (async () => {
                try {
                    const clipStart = Math.max(0, clipOffset - 25);
                    const clipDur = Math.max(5, Math.min(25, clipOffset - clipStart || 25));
                    const src = await resolveDirectAudioUrl(rawUrl);
                    const { buffer } = await renderAudioChunkToBuffer(src, clipStart, 1.0, clipDur, "clip", 1.0);
                    if (buffer && buffer.length > 1000) {
                        const snippet = await transcribeAudio(buffer.toString("base64"), "audio/mp3", model);
                        if (snippet) await savePodcastClip(caller, epTitle, clipOffset, snippet);
                    }
                } catch (_) {}
            })();
        }
        const clipMsg = isEn ? "Highlight clipped to your voice notes." : "הקטע נשמר בפתקים הקוליים שלך.";
        await playMessage(r, clipMsg, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "7" && session.type === "music") {
        // AI DJ: Queue 5 similar tracks cleanly into session.playlist
        const currentTitle = session.title || session.query || "Music";
        const similar = await getSimilarSongs(currentTitle, 5, user.settings?.model);
        if (similar && similar.length > 0) {
            const currentItem = {
                title: currentTitle,
                file: session.fileUrl?.includes("/audio/") ? session.fileUrl.split("/audio/")[1]?.split("?")[0] : null
            };
            session.playlist = {
                name: "AI DJ Radio",
                tracks: [currentItem, ...similar.map(s => ({ title: s, file: null }))],
                currentIndex: 0
            };
            const djMsg = isEn
                ? `AI DJ added ${similar.length} similar songs. Up next: ${similar[0]}.`
                : `די ג'יי חכם הוסיף ${similar.length} שירים דומים. השיר הבא הוא ${similar[0]}.`;
            await playMessage(r, djMsg, ttsOpts);
        } else {
            const errMsg = isEn ? "Could not generate similar songs right now." : "לא הצלחתי למצוא שירים דומים כרגע.";
            await playMessage(r, errMsg, ttsOpts);
        }
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "9" && session.type === "music" && session.playlist?.tracks?.length > 0) {
        session.playlist.currentIndex = (session.playlist.currentIndex || 0) + 1;
        if (session.playlist.currentIndex < session.playlist.tracks.length) {
            const nextTrack = session.playlist.tracks[session.playlist.currentIndex];
            const nextTitle = typeof nextTrack === "string" ? nextTrack : nextTrack.title;
            const nextFile = typeof nextTrack === "object" ? nextTrack.file : null;
            if (nextFile) {
                session.title = nextTitle;
                session.query = nextTitle;
                session.fileUrl = `${CONFIG.BASE_URL}/audio/${nextFile}`;
                session.offset = 0;
                session.isPaused = false;
                session.volume = 1.0;
                r.redirect(`${CONFIG.BASE_URL}/player-play`);
                return res.type("text/xml").send(r.toString());
            }
            const { searchAndDownloadMusic } = await import("./music.js");
            searchAndDownloadMusic(req.body.CallSid, nextTitle, { keepPlaylist: true, phone: req.body.From });
            r.redirect(`${CONFIG.BASE_URL}/music/wait-loop`);
            return res.type("text/xml").send(r.toString());
        }
        if (session.playlist.refillUrl) {
            r.redirect(session.playlist.refillUrl);
            return res.type("text/xml").send(r.toString());
        }
    }

    if (key === "#") {
        session.isPaused = true;
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "*") {
        session.isPaused = false;
        r.redirect(session.returnUrl || `${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "5") {
        session.isPaused = !session.isPaused;
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "1") {
        session.offset = Math.max(0, session.offset - 20);
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "3") {
        session.offset += 20;
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "4") {
        const jump = session.type === "podcast" ? 300 : 60;
        session.offset = Math.max(0, session.offset - jump);
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "6") {
        const jump = session.type === "podcast" ? 300 : 60;
        session.offset += jump;
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "2") {
        const volPrompt = isEn
            ? "Volume menu. Press 4 for louder, 6 for softer, 5 to resume."
            : "תפריט עוצמה. לחץ 4 להגברה, 6 להנמכה, 5 להמשך השמעה.";
        await gatherPlayOrSay(
            r,
            volPrompt,
            `${CONFIG.BASE_URL}/player-volume-action`,
            1,
            6,
            ttsOpts
        );
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "8") {
        const savePrompt = isEn
            ? "Save menu. Press 1 for Favorites, 2 for Workout, 3 for Chill, 4 for Driving, Star to cancel."
            : "תפריט שמירה. לחץ 1 למועדפים, 2 לאימון, 3 לצ'יל, 4 לנסיעה, כוכבית לביטול.";
        await gatherPlayOrSay(
            r,
            savePrompt,
            `${CONFIG.BASE_URL}/player-save-menu`,
            1,
            6,
            ttsOpts
        );
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/player-play`);
    res.type("text/xml").send(r.toString());
}

/**
 * Volume Sub-menu Action
 */
export async function handlePlayerVolume(req, res) {
    const r = new VoiceResponse();
    const session = getPlayerSession(req.body.CallSid);
    const key = req.body.Digits;

    if (key === "4") {
        session.volume = Math.min(2.5, (session.volume || 1.0) + 0.25);
    } else if (key === "6") {
        session.volume = Math.max(0.25, (session.volume || 1.0) - 0.25);
    }

    r.redirect(`${CONFIG.BASE_URL}/player-play`);
    res.type("text/xml").send(r.toString());
}

/**
 * Save / Favorite Sub-menu Action
 */
export async function handlePlayerSave(req, res) {
    const r = new VoiceResponse();
    const session = getPlayerSession(req.body.CallSid);
    const phone = req.body.From;
    const user = await getUser(phone);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const key = req.body.Digits;
    const track = session.title || session.query;

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    const playlistMap = {
        "1": "Favorites",
        "2": "Workout",
        "3": "Chill",
        "4": "Driving"
    };
    const targetPlaylist = playlistMap[key];

    try {
        if (targetPlaylist && track) {
            if (key === "1") await saveLikedSong(phone, track);
            await addToPlaylist(phone, targetPlaylist, track);
            console.log(`[Player] 💾 [Call: ${req.body.CallSid}] Saved "${track}" to playlist "${targetPlaylist}"`);
            const msg = isEn ? `Added to ${targetPlaylist}.` : `נוסף ל${targetPlaylist}.`;
            await playMessage(r, msg, ttsOpts);
        }
    } catch (err) {
        console.error(`[Player] ❌ Error saving song:`, err.message);
    }

    r.redirect(`${CONFIG.BASE_URL}/player-play`);
    res.type("text/xml").send(r.toString());
}

/**
 * Post-finish Action Handler (when song or podcast ends naturally and user presses 8)
 */
export async function handlePlayerPostFinish(req, res) {
    const r = new VoiceResponse();
    const session = getPlayerSession(req.body.CallSid);
    const phone = req.body.From;
    const user = await getUser(phone);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const key = req.body.Digits;
    const returnDest = session.returnUrl || `${CONFIG.BASE_URL}/twiml`;

    // The audio has ended by the time we get here
    const playedMs = session.startTime ? Date.now() - session.startTime : null;
    console.log(`[Player] ⏹️ [Call: ${req.body.CallSid}] post-finish: digits=${key ?? "none"}, afterPrompt=${Boolean(req.query.afterPrompt)}, ${playedMs !== null ? `${(playedMs / 1000).toFixed(1)}s after play started` : "no play start"}, callStatus=${req.body.CallStatus || "?"}, type=${session.type}, title="${session.title || session.query || ""}"`);
    session.isPlaying = false;
    if (session.type === "music" && !session.songFinished) {
        session.songFinished = true;
        if (phone) clearLastSong(phone, session.title || session.query).catch(() => {});
    }

    try {
        // Seamless auto-continuation for long podcasts split into fast low-bandwidth chunks
        if (!key && session.type === "podcast" && session.lastChunkCapped) {
            session.lastChunkCapped = false;
            const adv = (session.lastChunkDuration || PODCAST_COLD_CHUNK_SECONDS) * (session.speed || 1.0);
            session.offset = Math.round((session.lastChunkStartOffset || session.offset || 0) + adv);
            console.log(`[Player] ⏭️ [Call: ${req.body.CallSid}] Continuing next podcast chunk at ${session.offset}s (spd=${session.speed || 1.0}x)`);
            r.redirect(`${CONFIG.BASE_URL}/player-play`);
            return res.type("text/xml").send(r.toString());
        }

        // Podcast truly reached the end -> clear bookmark and announce finished options once
        if (!key && session.type === "podcast" && !req.query.afterPrompt) {
            if (session.episodeKey && phone) {
                clearPodcastProgress(phone, session.episodeKey).catch(() => {});
            }
            const finishMsg = isEn ? "Finished. Press 8 to save, or Star for menu." : "ההשמעה הסתיימה. לחץ 8 לשמירה, או כוכבית לתפריט.";
            await gatherPlayOrSay(
                r,
                finishMsg,
                `${CONFIG.BASE_URL}/player-post-finish?afterPrompt=1`,
                1,
                5,
                ttsOpts
            );
            r.redirect(returnDest);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "8") {
            const trackToSave = session.title || session.query;
            if (trackToSave) {
                await saveLikedSong(phone, trackToSave);
                console.log(`[Player] ❤️ [Call: ${req.body.CallSid}] Saved track to favorites: "${trackToSave}"`);
                const msg = isEn ? "Song saved to favorites." : "השיר נשמר במועדפים.";
                await playMessage(r, msg, ttsOpts);
            } else {
                const msg = isEn ? "No active song to save." : "אין שיר פעיל לשמירה.";
                await playMessage(r, msg, ttsOpts);
            }
            r.redirect(returnDest);
            return res.type("text/xml").send(r.toString());
        }

        if (key === "*") {
            r.redirect(returnDest);
            return res.type("text/xml").send(r.toString());
        }

        // If continuous album/playlist is playing, autoplay next track!
        if (session.playlist && session.playlist.tracks && session.playlist.tracks.length > 0) {
            session.playlist.currentIndex = (session.playlist.currentIndex || 0) + 1;
            if (session.playlist.currentIndex < session.playlist.tracks.length) {
                const nextTrack = session.playlist.tracks[session.playlist.currentIndex];
                const nextTitle = typeof nextTrack === "string" ? nextTrack : nextTrack.title;
                const nextFile = typeof nextTrack === "object" ? nextTrack.file : null;

                console.log(`[Player] ⏭️ [Call: ${req.body.CallSid}] Autoplaying next track: "${nextTitle}" (${session.playlist.currentIndex + 1}/${session.playlist.tracks.length})`);

                if (nextFile) {
                    session.title = nextTitle;
                    session.query = nextTitle;
                    session.fileUrl = `${CONFIG.BASE_URL}/audio/${nextFile}`;
                    session.offset = 0;
                    session.isPaused = false;
                    session.volume = 1.0;
                    r.redirect(`${CONFIG.BASE_URL}/player-play`);
                    return res.type("text/xml").send(r.toString());
                }

                const { searchAndDownloadMusic } = await import("./music.js");
                searchAndDownloadMusic(req.body.CallSid, nextTitle, { keepPlaylist: true, phone });
                r.redirect(`${CONFIG.BASE_URL}/music/wait-loop`);
                return res.type("text/xml").send(r.toString());
            }
            // Endless AI DJ: fetch another set for the same mood
            if (session.playlist.refillUrl) {
                r.redirect(session.playlist.refillUrl);
                return res.type("text/xml").send(r.toString());
            }
        }
    } catch (err) {
        console.error(`[Player] ❌ Error in post-finish handler:`, err.message);
    }

    r.redirect(returnDest);
    res.type("text/xml").send(r.toString());
}
