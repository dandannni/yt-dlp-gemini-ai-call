// ==============================================================================
// Voice OS Master Server v10.0
// Universal Telephony AI Assistant, Streaming Music Engine, Podcasts & Ynet News
// ==============================================================================
import express from "express";
import http from "http";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { CONFIG, resolveSafeFilePath } from "./src/config.js";
import { initDB, saveTrackToGridFS, ensureTrackCachedOnDisk } from "./src/db.js";
import { warmupStaticPrompts } from "./src/services/tts.js";
import { ensureYtDlpBinary, startYouTubeWarmup } from "./src/services/music.js";
import { startWarp, getWarpStatus } from "./src/services/warp.js";
import { attachMediaStreamServer } from "./src/services/liveCall.js";
import { warmupWhatsNew, clearCallWelcome } from "./src/services/whatsNew.js";
import { recordFailure, trackOutboundBytes, getFailureSummary, metrics } from "./src/services/logger.js";
import { startKeepAlive } from "./src/services/keepAlive.js";
import { startTopHitsAutoUpdater } from "./src/services/topHits.js";

// Core Services
import {
    handleStreamAudio,
    handlePlayerPlay,
    handlePlayerAction,
    handlePlayerVolume,
    handlePlayerSave,
    handlePlayerPostFinish,
    handlePlayerContinue,
    verifyStreamToken,
    saveActivePlaybackProgress,
    playerSessions
} from "./src/services/player.js";
import { makeSongChunkHandler } from "./src/services/songStream.js";

// Route Modules
import mainMenuRoutes from "./src/routes/mainMenu.js";
import geminiChatRoutes from "./src/routes/geminiChat.js";
import musicRoutes from "./src/routes/musicRoutes.js";
import albumRoutes from "./src/routes/albumRoutes.js";
import djRoutes from "./src/routes/djRoutes.js";
import podcastRoutes from "./src/routes/podcastRoutes.js";
import newsRoutes from "./src/routes/newsRoutes.js";
import voiceCommandRoutes from "./src/routes/voiceCommandRoutes.js";
import youtubeRoutes from "./src/routes/youtubeRoutes.js";
import appRoutes from "./src/routes/appRoutes.js";
import resumeRoutes from "./src/routes/resumeRoutes.js";
import museBriefingRoutes from "./src/routes/museBriefingRoutes.js";
import { serveHugeEpisode, HUGE_AUDIO_ROUTE } from "./src/services/hugeAudio.js";

const app = express();
app.set("trust proxy", 1);
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// Auto-detect BASE_URL if no PUBLIC_URL / RENDER_EXTERNAL_URL env var was locked in,
// plus Request & Failure Watchdog Logger for Twilio Webhooks
app.use((req, res, next) => {
    const reqStart = Date.now();
    const fwdHost = req.get("x-forwarded-host") || req.get("host");
    if (!CONFIG.LOCKED_BASE_URL && fwdHost && !fwdHost.startsWith("localhost") && !fwdHost.startsWith("127.0.0.1")) {
        const proto = (req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0].trim();
        CONFIG.BASE_URL = `${proto}://${fwdHost}`.replace(/\/$/, "");
    }

    const isAudioPath = req.path.startsWith("/audio") || req.path.startsWith(HUGE_AUDIO_ROUTE) || req.path.startsWith("/tracks") || req.path === "/stream-audio" || req.path === "/song-chunk" || (req.path.startsWith("/music/") && req.path.endsWith(".mp3"));
    const isHealthPath = req.path === "/health" || req.path === "/ping" || req.path === "/" || req.path === "/favicon.ico";
    const isAppPath = req.path === "/app" || req.path.startsWith("/app/");
    const callSid = req.body?.CallSid || req.query?.callSid || null;
    if (isAudioPath) {
        metrics.totalAudioRequests++;
        console.log(`[HTTP] 🎵 ${req.method} ${req.path} | Call: ${callSid || "none"} | Range: ${req.headers.range || "full"}`);
    } else if (!isHealthPath && !isAppPath) {
        metrics.totalWebhookRequests++;
        const rawCaller = req.body?.From || req.query?.From || "web";
        const maskedCaller = rawCaller === "web" ? "web" : (String(rawCaller).length > 4 ? `***${String(rawCaller).slice(-4)}` : "***");
        const digits = req.body?.Digits !== undefined ? `[DTMF: "${req.body.Digits}"]` : "";
        console.log(`[HTTP] 📲 ${req.method} ${req.path} | Call: ${callSid || "web"} | Caller: ${maskedCaller} ${digits}`);
        if (req.query?.fallback) {
            metrics.twilioFallbackTriggers++;
            recordFailure("TWILIO_FALLBACK_HIT", "Twilio hit fallback URL because primary handler failed", {
                callSid,
                path: req.path,
                detail: `ErrorCode=${req.body?.ErrorCode || "?"} ErrorUrl=${req.body?.ErrorUrl || "?"}`
            });
        }
    }

    res.on("finish", () => {
        const ms = Date.now() - reqStart;
        if (!isHealthPath) {
            const loc = res.getHeader("content-length") || res.getHeader("transfer-encoding") || "-";
            console.log(`[HTTP] ✅ ${req.method} ${req.path} -> ${res.statusCode} in ${ms}ms (size/enc=${loc})`);
        }
        if (!isAudioPath && !isHealthPath && !isAppPath && ms > 6000) {
            recordFailure("SLOW_WEBHOOK", `Webhook took ${ms}ms (Twilio limit is 15000ms)`, { callSid, path: req.path, status: res.statusCode });
        }
        if (res.statusCode >= 500) {
            recordFailure("HTTP_5XX", `Server returned HTTP ${res.statusCode} after ${ms}ms`, { callSid, path: req.path, status: res.statusCode });
        } else if (res.statusCode >= 400 && req.path !== "/favicon.ico" && !isAppPath) {
            recordFailure("HTTP_4XX", `Returned HTTP ${res.statusCode} after ${ms}ms`, { callSid, path: req.path, status: res.statusCode });
        }
    });

    res.on("close", () => {
        if (!res.writableEnded && !isHealthPath && !isAppPath) {
            const ms = Date.now() - reqStart;
            console.warn(`[HTTP] ⚠️ CLIENT_ABORT on ${req.method} ${req.path} after ${ms}ms (Call: ${callSid || "none"})`);
            if (isAudioPath || ms > 2000) {
                recordFailure("CLIENT_ABORT", `Client closed ${req.path} prematurely after ${ms}ms`, { callSid, path: req.path, detail: `Elapsed=${ms}ms` });
            }
        }
    });

    next();
});

// ------------------------------------------------------------------------------
// Health Check & Failure Telemetry
// ------------------------------------------------------------------------------
app.get("/", (req, res) => {
    res.send("🚀 Voice OS v10.1 Low-Bandwidth Online! Connected and ready.");
});

// Lightweight keep-alive target for the self-ping and external uptime pingers.
// Does no DB or telemetry work, and is excluded from request logging.
app.get("/ping", (req, res) => {
    res.set("Cache-Control", "no-store").type("text/plain").send("ok");
});

app.get("/health", (req, res) => {
    res.json({
        status: "ok",
        version: "10.1.0",
        startedAt: metrics.startedAt
    });
});

// Admin auth: compares header x-admin-secret against ADMIN_SECRET (or TWILIO_AUTH_TOKEN). Disabled if neither is set.
function isAdminRequest(req) {
    const expected = CONFIG.ADMIN_SECRET;
    if (!expected) return false;
    const provided = String(req.headers["x-admin-secret"] || "");
    const a = crypto.createHash("sha256").update(provided).digest();
    const b = crypto.createHash("sha256").update(expected).digest();
    return crypto.timingSafeEqual(a, b);
}

app.get("/admin/fail-logs", (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(401).json({ error: "Unauthorized" });
    }
    res.json(getFailureSummary(100));
});

// ------------------------------------------------------------------------------
// Static Audio File Server with HTTP Range Support & Edge Caching (Low Bandwidth!)
// ------------------------------------------------------------------------------
async function serveAudioFile(req, res) {
    const filename = String(req.params.filename || "");

    // Security Whitelist: Pre-rendered IVR voice prompts (prompt_*.mp3) and dynamic AI speech (tts_*.mp3)
    // are allowed for Twilio telephony playback; music tracks require a verified active telephony call token.
    if (!filename.startsWith("prompt_") && !filename.startsWith("tts_") && !filename.startsWith("podcast_")) {
        const callSid = req.query.callSid;
        const token = req.query.token;
        if (!verifyStreamToken(callSid, token)) {
            console.warn(`[Security] 🚫 Blocked direct track access: ${filename} from IP ${req.ip}`);
            return res.status(403).send("403 Forbidden: Audio is strictly accessible via active whitelisted phone calls.");
        }
    }

    // Only plain file names are allowed (blocks ../ path traversal, including URL-encoded %2F)
    const candidates = [CONFIG.DOWNLOAD_DIR, "public/tracks", "public"].map(dir => resolveSafeFilePath(dir, filename));
    if (candidates.some(c => !c)) {
        console.warn(`[Security] 🚫 Blocked unsafe audio filename from IP ${req.ip}`);
        return res.status(400).send("Invalid filename");
    }
    let filePath = candidates.find(c => fs.existsSync(c) && fs.statSync(c).isFile()) || null;
    if (!filePath && filename.endsWith(".mp3")) {
        filePath = await ensureTrackCachedOnDisk(filename);
    }

    if (!filePath || !fs.existsSync(filePath)) {
        recordFailure("AUDIO_404", `Audio file not found: ${filename}`, { callSid: req.query?.callSid, path: req.originalUrl, status: 404 });
        return res.status(404).send("File not found or expired");
    }

    const stat = fs.statSync(filePath);
    const totalSize = stat.size;
    const isPrompt = filename.startsWith("prompt_");
    const isTts = filename.startsWith("tts_");
    const cacheHeader = isPrompt
        ? "public, max-age=604800, immutable"
        : (isTts ? "private, max-age=300" : "public, max-age=3600");
    const etag = `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;

    if (req.headers["if-none-match"] === etag) {
        return res.status(304).end();
    }

    const range = req.headers.range;
    if (range) {
        const parts = range.replace(/bytes=/, "").split("-");
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? Math.min(parseInt(parts[1], 10), totalSize - 1) : totalSize - 1;
        if (isNaN(start) || start < 0 || start >= totalSize || end < start) {
            res.setHeader("Content-Range", `bytes */${totalSize}`);
            return res.status(416).end();
        }
        const chunkSize = (end - start) + 1;
        res.writeHead(206, {
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Accept-Ranges": "bytes",
            "Content-Length": chunkSize,
            "Content-Type": "audio/mpeg",
            "Cache-Control": cacheHeader,
            "ETag": etag
        });
        trackOutboundBytes(chunkSize);
        const stream = fs.createReadStream(filePath, { start, end });
        req.on("close", () => stream.destroy());
        return stream.pipe(res);
    }

    res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Content-Length": totalSize,
        "Accept-Ranges": "bytes",
        "Cache-Control": cacheHeader,
        "ETag": etag
    });
    trackOutboundBytes(totalSize);
    const stream = fs.createReadStream(filePath);
    req.on("close", () => stream.destroy());
    stream.pipe(res);
}

// ------------------------------------------------------------------------------
// Secure Admin Upload: Direct-to-MongoDB GridFS & Disk Storage
// ------------------------------------------------------------------------------
app.post("/admin/upload-track", express.raw({ type: "*/*", limit: "25mb" }), async (req, res) => {
    if (!isAdminRequest(req)) {
        return res.status(401).send("Unauthorized");
    }

    const filename = String(req.query.name || "");
    if (!filename || !req.body || req.body.length === 0) {
        return res.status(400).send("Missing filename or file payload");
    }
    if (!/^[A-Za-z0-9._-]+\.mp3$/.test(filename)) {
        return res.status(400).send("Invalid filename: use letters, numbers, . _ - and a .mp3 extension");
    }
    const diskPath = resolveSafeFilePath(CONFIG.DOWNLOAD_DIR, filename);
    if (!diskPath) {
        return res.status(400).send("Invalid filename");
    }

    try {
        fs.writeFileSync(diskPath, req.body);
        await saveTrackToGridFS(filename, req.body);
        console.log(`[Admin] 💾 Stored track in MongoDB Atlas & disk: ${filename} (${req.body.length} bytes)`);
        res.json({ success: true, filename, bytes: req.body.length });
    } catch (err) {
        console.error(`[Admin] ❌ Upload error for ${filename}:`, err.message);
        res.status(500).json({ error: err.message });
    }
});

app.get("/audio/:filename", serveAudioFile);
app.get("/tracks/:filename", serveAudioFile);
app.get("/music/:filename", serveAudioFile); // backward compatibility alias
app.get(`${HUGE_AUDIO_ROUTE}/:file`, serveHugeEpisode); // Cleo Abram's newest videos as audio (see src/services/hugeAudio.js)

// ------------------------------------------------------------------------------
// Universal Streaming & Seeking Player Engine (FFmpeg -ss offset)
// ------------------------------------------------------------------------------
app.get("/stream-audio", handleStreamAudio);
// Song pieces from the background conversion (see src/services/songStream.js)
app.get("/song-chunk", makeSongChunkHandler({ verifyStreamToken, hasSession: (sid) => playerSessions.has(sid) }));
app.all("/player-play", handlePlayerPlay);
app.all("/player-action", handlePlayerAction);
app.all("/player-volume-action", handlePlayerVolume);
app.all("/player-save-menu", handlePlayerSave);
app.all("/player-post-finish", handlePlayerPostFinish);
app.all("/player-continue", handlePlayerContinue); // next song piece while the song is still converting

// ------------------------------------------------------------------------------
// Mount Modular IVR Subsystems
// ------------------------------------------------------------------------------
app.use("/", museBriefingRoutes);          // /admin/muse-briefings (authenticated Muse briefing inbox)
app.use("/", mainMenuRoutes);              // /twiml, /main-menu-router
app.use("/chat", geminiChatRoutes);        // /chat/menu, /chat/process-speech, /chat/settings...
app.use("/music", musicRoutes);            // /music/menu, /music/process-search, /music/browse...
app.use("/dj", djRoutes);                  // /dj/menu, /dj/select, /dj/more (AI DJ by mood)
app.use("/albums", albumRoutes);          // /albums/menu, /albums/select, /albums/browse...
app.use("/podcasts", podcastRoutes);      // /podcasts/menu, /podcasts/browse...
app.use("/youtube", youtubeRoutes);        // /youtube/menu, /youtube/browse...
app.use("/news", newsRoutes);              // /news/menu, /news/read, /news/action...
app.use("/voice-command", voiceCommandRoutes); // #, universal voice command shortcut & notes
app.use("/resume", resumeRoutes);          // "continue where I left off" (main menu 9)
app.use("/app", appRoutes);                // Mobile Web Dashboard (/app, /app/login, /app/api/*)

// Twilio Call Status Callback (saves song/podcast position automatically if caller hangs up mid-play)
app.all("/call-status", async (req, res) => {
    try {
        clearCallWelcome(req.body?.CallSid);
        await saveActivePlaybackProgress(req.body?.CallSid, req.body?.From);
    } catch (_) {}
    res.status(200).send("OK");
});

// Global Star (*) fallback redirect
app.all("/interrupt-router", (req, res) => {
    res.redirect(`${CONFIG.BASE_URL}/twiml`);
});

// Global Safety Error Handler: Logs failure & prevents HTTP 500 so Twilio never fails over to backup URL!
app.use((err, req, res, next) => {
    if (err?.type === "entity.too.large" || err?.status === 413) {
        if (res.headersSent) return next(err);
        return res.status(413).json({ error: "Payload too large" });
    }
    const callSid = req.body?.CallSid || req.query?.callSid || null;
    recordFailure("EXPRESS_CRASH", err?.message || "Unhandled error", {
        callSid,
        path: req.originalUrl,
        status: 500,
        detail: err?.stack
    });
    if (res.headersSent) return next(err);
    if (callSid || (req.method === "POST" && req.headers["user-agent"]?.includes("Twilio"))) {
        return res.status(200).type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response><Redirect method="POST">${CONFIG.BASE_URL}/twiml</Redirect></Response>`);
    }
    res.status(500).send("Internal Server Error");
});

// ------------------------------------------------------------------------------
// Server Startup
// ------------------------------------------------------------------------------
async function startServer() {
    await initDB();
    const httpServer = http.createServer(app);
    attachMediaStreamServer(httpServer);

    httpServer.listen(CONFIG.PORT, () => {
        console.log(`====================================================`);
        console.log(`🚀 Voice OS v10.1 (Low-Bandwidth Edition) running on Port ${CONFIG.PORT}`);
        console.log(`🌐 Base URL: ${CONFIG.BASE_URL}`);
        console.log(`====================================================`);
        warmupStaticPrompts().catch(() => {});
        warmupWhatsNew().catch(() => {});
        startKeepAlive();
        startTopHitsAutoUpdater();
        ensureYtDlpBinary().catch((err) => console.warn("[Startup] yt-dlp binary check:", err.message));
        startWarp().catch((err) => console.warn("[Startup] WARP:", err.message)); // YouTube via Cloudflare WARP (falls back to direct)
        startYouTubeWarmup(); // pre-solves YouTube's player challenge in the background (only with cookies)
        // NOTE: Startup podcast bulk-downloading removed to prevent Render 512MB OOM crashes and 5GB bandwidth exhaustion!
        // Podcasts now stream on-demand in 0.14s at 20kbps directly via FFmpeg HTTP Range / pipe!
    });
}

export { app, isAdminRequest };

if (process.env.VOICEOS_SKIP_AUTOSTART !== "1") {
    startServer();
}
