import { spawn } from "child_process";
import { Readable } from "stream";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import twilio from "twilio";
import { CONFIG } from "../config.js";
import { gatherPlayOrSay, playMessage, getUserTtsOptions } from "./tts.js";
import { resolveDirectAudioUrl } from "./podcasts.js";
import { saveLikedSong, addToPlaylist, getUser } from "../db.js";
import { recordFailure, trackOutboundBytes } from "./logger.js";

const VoiceResponse = twilio.twiml.VoiceResponse;
const STREAM_SECRET = CONFIG.TWILIO_AUTH_TOKEN || "voice-os-telephony-security-secret";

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
            volume: 1.0,
            returnUrl: `${CONFIG.BASE_URL}/twiml`,
            playlist: null,
            lastChunkCapped: false,
            lastChunkStartOffset: 0
        });
    }
    return playerSessions.get(callSid);
}

const PODCAST_CHUNK_SECONDS = 1200; // 20-minute segments (max ~3MB/chunk @ 20kbps)

/**
 * Handle HTTP Streaming of Audio with exact FFmpeg offset, volume, and clean presentation timestamps
 */
export async function handleStreamAudio(req, res) {
    const fileUrl = req.query.url;
    const callSid = req.query.callSid;
    const token = req.query.token;
    const offset = Math.max(0, parseFloat(req.query.offset) || 0);
    const volume = Math.max(0.1, parseFloat(req.query.volume) || 1.0);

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
    const audioBitrate = session.type === "podcast" ? "20k" : "32k";
    const chunkThresholdBytes = session.type === "podcast" ? (PODCAST_CHUNK_SECONDS - 15) * 2400 : Number.MAX_SAFE_INTEGER;

    // Resolve local file if URL points to our own audio storage
    let localFilePath = null;
    if (fileUrl.includes("/audio/") || fileUrl.includes("/music/") || fileUrl.includes("/tracks/")) {
        const parts = fileUrl.split("/audio/")[1] || fileUrl.split("/music/")[1] || fileUrl.split("/tracks/")[1];
        if (parts) {
            const cleanPart = parts.split("?")[0];
            const candidate1 = path.resolve(CONFIG.DOWNLOAD_DIR, cleanPart);
            const candidate2 = path.resolve("public/tracks", cleanPart);
            const candidate3 = path.resolve("public", cleanPart);
            if (fs.existsSync(candidate1)) {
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

    let streamSource = fileUrl;
    if (!localFilePath && (fileUrl.startsWith("http://") || fileUrl.startsWith("https://"))) {
        streamSource = await resolveDirectAudioUrl(fileUrl);
    }

    const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

    // Remote stream with offset === 0: fetch in Node (fast TLS/CDN handling) and pipe to FFmpeg stdin
    if (!localFilePath && offset === 0) {
        const abortCtrl = new AbortController();
        let child = null;

        req.on("close", () => {
            try { abortCtrl.abort(); } catch (_) {}
            try { if (child) child.kill("SIGKILL"); } catch (_) {}
        });

        try {
            const remoteRes = await fetch(streamSource, {
                headers: { "User-Agent": CHROME_UA, "Accept": "*/*" },
                redirect: "follow",
                signal: abortCtrl.signal
            });

            if (!remoteRes.ok || !remoteRes.body) {
                console.error(`[Player] ❌ Upstream audio HTTP ${remoteRes.status} for ${streamSource.slice(0, 80)}`);
                recordFailure("STREAM_UPSTREAM", `Upstream audio returned HTTP ${remoteRes.status}`, { callSid, path: req.originalUrl, status: 502, detail: streamSource.slice(0, 100) });
                return res.status(502).send(`Upstream audio error: HTTP ${remoteRes.status}`);
            }

            res.setHeader("Content-Type", "audio/mpeg");
            res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate, max-age=0");
            res.setHeader("Pragma", "no-cache");
            res.setHeader("Expires", "0");
            res.setHeader("Transfer-Encoding", "chunked");
            if (typeof res.flushHeaders === "function") {
                res.flushHeaders();
            }

            const ffArgs = [
                "-probesize", "524288",
                "-analyzeduration", "2000000",
                "-i", "pipe:0"
            ];
            if (volume !== 1.0) {
                ffArgs.push("-filter:a", `volume=${volume}`);
            }
            if (session.type === "podcast") {
                ffArgs.push("-t", PODCAST_CHUNK_SECONDS.toString());
            }
            ffArgs.push(
                "-vn", // CRITICAL: Skip embedded album artwork/video to prevent hang & 30s timeout
                "-map", "0:a:0", // Strictly map only the first audio stream
                "-c:a", "libmp3lame",
                "-b:a", audioBitrate,
                "-ac", "1",
                "-ar", "16000",
                "-f", "mp3",
                "pipe:1"
            );

            let bytesSent = 0;
            child = spawn("ffmpeg", ffArgs);
            child.stdin.on("error", () => {});
            child.stdout.on("data", (chunk) => {
                bytesSent += chunk.length;
                trackOutboundBytes(chunk.length);
            });
            child.stdout.pipe(res);

            let stderrBuf = "";
            child.stderr.on("data", (d) => {
                if (stderrBuf.length < 1024) stderrBuf += d.toString();
            });
            child.on("error", (e) => {
                console.error("[Player] ❌ FFmpeg spawn error:", e.message);
                recordFailure("STREAM_FFMPEG", e.message, { callSid, path: req.originalUrl });
                try { res.end(); } catch (_) {}
            });
            child.on("close", (code) => {
                if (bytesSent >= chunkThresholdBytes) {
                    session.lastChunkCapped = true;
                }
                if (code !== 0 && code !== null && !abortCtrl.signal.aborted) {
                    console.warn(`[Player] ⚠️ FFmpeg pipe exited (${code}): ${stderrBuf.slice(-200)}`);
                    recordFailure("STREAM_FFMPEG", `FFmpeg pipe exited (${code})`, { callSid, path: req.originalUrl, detail: stderrBuf.slice(-150) });
                }
                try { res.end(); } catch (_) {}
            });

            const nodeReadable = Readable.fromWeb(remoteRes.body);
            nodeReadable.on("error", () => {
                try { if (child) child.kill("SIGKILL"); } catch (_) {}
            });
            nodeReadable.pipe(child.stdin);
            return;
        } catch (err) {
            if (!abortCtrl.signal.aborted) {
                console.error("[Player] ❌ Remote fetch stream error:", err.message);
                recordFailure("STREAM_FETCH", err.message, { callSid, path: req.originalUrl, detail: streamSource.slice(0, 100) });
            }
            try { if (!res.headersSent) res.status(502).send("Stream error"); else res.end(); } catch (_) {}
            return;
        }
    }

    // Strict Anti-Cache Headers for dynamic offset/volume FFmpeg streams
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("Transfer-Encoding", "chunked");
    if (typeof res.flushHeaders === "function") {
        res.flushHeaders(); // Satisfies Cloudflare/Render 30s initial response timeout instantly
    }

    let ffmpegArgs = [];
    if (localFilePath) {
        ffmpegArgs.push("-probesize", "524288", "-analyzeduration", "1000000");
        if (offset > 0) {
            ffmpegArgs.push("-ss", offset.toString());
        }
        ffmpegArgs.push("-i", localFilePath);
    } else {
        ffmpegArgs.push(
            "-user_agent", CHROME_UA,
            "-probesize", "524288",
            "-analyzeduration", "2000000",
            "-reconnect", "1",
            "-reconnect_streamed", "1",
            "-reconnect_delay_max", "5"
        );
        if (offset > 0) {
            ffmpegArgs.push("-ss", offset.toString());
        }
        ffmpegArgs.push("-i", streamSource);
    }

    if (volume !== 1.0) {
        ffmpegArgs.push("-filter:a", `volume=${volume}`);
    }
    if (session.type === "podcast") {
        ffmpegArgs.push("-t", PODCAST_CHUNK_SECONDS.toString());
    }

    ffmpegArgs.push(
        "-vn",
        "-map", "0:a:0",
        "-c:a", "libmp3lame",
        "-b:a", audioBitrate,
        "-ac", "1",
        "-ar", "16000",
        "-f", "mp3",
        "pipe:1"
    );

    let bytesSent = 0;
    const child = spawn("ffmpeg", ffmpegArgs);
    child.stdout.on("data", (chunk) => {
        bytesSent += chunk.length;
        trackOutboundBytes(chunk.length);
    });
    child.stdout.pipe(res);

    let stderrBuf = "";
    child.stderr.on("data", (d) => {
        if (stderrBuf.length < 1024) stderrBuf += d.toString();
    });

    req.on("close", () => {
        try {
            child.kill("SIGKILL");
        } catch (e) {}
    });

    child.on("close", (code) => {
        if (bytesSent >= chunkThresholdBytes) {
            session.lastChunkCapped = true;
        }
        if (code !== 0 && code !== null) {
            console.warn(`[Player] ⚠️ FFmpeg exited (${code}): ${stderrBuf.slice(-200)}`);
            recordFailure("STREAM_FFMPEG", `FFmpeg seek stream exited (${code})`, { callSid, path: req.originalUrl, detail: stderrBuf.slice(-150) });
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
    const cb = Date.now();
    const token = generateStreamToken(req.body.CallSid);
    const offset = Math.max(0, parseFloat(session.offset) || 0);
    const vol = parseFloat(session.volume) || 1.0;

    // Fast Zero-FFmpeg Direct Path for pre-compressed local/GridFS tracks at offset=0 & volume=1.0
    let playUrl = `${CONFIG.BASE_URL}/stream-audio?url=${encodeURIComponent(session.fileUrl)}&callSid=${encodeURIComponent(req.body.CallSid)}&token=${token}&offset=${offset}&volume=${vol}&_cb=${cb}`;
    if (offset === 0 && Math.abs(vol - 1.0) < 0.05 && (session.fileUrl.includes("/audio/") || session.fileUrl.includes("/tracks/"))) {
        const part = session.fileUrl.split("/audio/")[1] || session.fileUrl.split("/tracks/")[1];
        const cleanPart = part ? part.split("?")[0] : "";
        if (cleanPart && !cleanPart.startsWith("track_")) {
            playUrl = `${CONFIG.BASE_URL}/audio/${cleanPart}?callSid=${encodeURIComponent(req.body.CallSid)}&token=${token}`;
        }
    }

    console.log(`[Player] ▶️ [Call: ${req.body.CallSid}] Playing: "${session.title || session.query}" from ${session.offset.toFixed(1)}s`);

    const g = r.gather({
        input: "dtmf",
        numDigits: 1,
        action: `${CONFIG.BASE_URL}/player-action`,
        method: "POST",
        timeout: 0
    });
    g.play(playUrl);

    if (session.type === "podcast") {
        // Defer prompt to /player-post-finish so 20-minute chunks can seamlessly auto-continue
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
 * Twilio TwiML Player Action Handler (Keys 1, 3, 4, 5, 6, 2, 8, *)
 */
export async function handlePlayerAction(req, res) {
    const r = new VoiceResponse();
    const session = getPlayerSession(req.body.CallSid);
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const key = req.body.Digits;

    if (!session.isPaused && session.startTime) {
        const elapsed = (Date.now() - session.startTime) / 1000;
        session.offset = Math.max(0, session.offset + elapsed);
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
            ? "Save menu. Press 1 for favorites, 2 for playlists, Star to cancel."
            : "תפריט שמירה. לחץ 1 למועדפים, 2 לפלייליסט, כוכבית לביטול.";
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

    try {
        if (key === "1") {
            if (track) {
                await saveLikedSong(phone, track);
                console.log(`[Player] ❤️ [Call: ${req.body.CallSid}] Saved to favorites: "${track}"`);
                const msg = isEn ? "Song saved to favorites." : "השיר נשמר במועדפים.";
                await playMessage(r, msg, ttsOpts);
            }
        } else if (key === "2") {
            if (track) {
                await addToPlaylist(phone, "My Playlist", track);
                console.log(`[Player] 📋 [Call: ${req.body.CallSid}] Added to playlist: "${track}"`);
                const msg = isEn ? "Added to playlist." : "השיר נוסף לפלייליסט.";
                await playMessage(r, msg, ttsOpts);
            }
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

    try {
        // Seamless auto-continuation for long podcasts split into 20-minute low-bandwidth chunks
        if (!key && session.type === "podcast" && session.lastChunkCapped) {
            session.lastChunkCapped = false;
            session.offset = (session.lastChunkStartOffset || session.offset || 0) + PODCAST_CHUNK_SECONDS;
            console.log(`[Player] ⏭️ [Call: ${req.body.CallSid}] Continuing next podcast chunk at ${session.offset}s`);
            r.redirect(`${CONFIG.BASE_URL}/player-play`);
            return res.type("text/xml").send(r.toString());
        }

        // Podcast truly reached the end -> announce finished options once
        if (!key && session.type === "podcast" && !req.query.afterPrompt) {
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
                searchAndDownloadMusic(req.body.CallSid, nextTitle);
                r.redirect(`${CONFIG.BASE_URL}/music/wait-loop`);
                return res.type("text/xml").send(r.toString());
            }
        }
    } catch (err) {
        console.error(`[Player] ❌ Error in post-finish handler:`, err.message);
    }

    r.redirect(returnDest);
    res.type("text/xml").send(r.toString());
}
