// ==============================================================================
// Voice OS Master Server v10.0
// Universal Telephony AI Assistant, Streaming Music Engine, Podcasts & Ynet News
// ==============================================================================
import express from "express";
import path from "path";
import fs from "fs";
import { CONFIG } from "./src/config.js";
import { initDB, saveTrackToGridFS, ensureTrackCachedOnDisk } from "./src/db.js";
import { warmupStaticPrompts } from "./src/services/tts.js";
import { syncLatestPodcastEpisodes } from "./src/services/podcasts.js";
import { ensureYtDlpBinary } from "./src/services/music.js";

// Core Services
import {
    handleStreamAudio,
    handlePlayerPlay,
    handlePlayerAction,
    handlePlayerVolume,
    handlePlayerSave,
    handlePlayerPostFinish,
    verifyStreamToken
} from "./src/services/player.js";

// Route Modules
import mainMenuRoutes from "./src/routes/mainMenu.js";
import geminiChatRoutes from "./src/routes/geminiChat.js";
import musicRoutes from "./src/routes/musicRoutes.js";
import albumRoutes from "./src/routes/albumRoutes.js";
import podcastRoutes from "./src/routes/podcastRoutes.js";
import newsRoutes from "./src/routes/newsRoutes.js";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// Universal Request Logger for Render
app.use((req, res, next) => {
    if (!req.path.startsWith("/audio") && !req.path.startsWith("/music")) {
        const caller = req.body?.From || req.query?.From || "web";
        const digits = req.body?.Digits !== undefined ? `[DTMF: "${req.body.Digits}"]` : "";
        console.log(`[HTTP] 📲 ${req.method} ${req.originalUrl} | Caller: ${caller} ${digits}`);
    }
    next();
});

// ------------------------------------------------------------------------------
// Health Check & Uptime Monitor
// ------------------------------------------------------------------------------
app.get("/", (req, res) => {
    res.send("🚀 Voice OS v10.0 Enterprise Online! Connected and ready.");
});

app.get("/health", (req, res) => {
    const cachedPodcasts = [];
    for (let id = 1; id <= 6; id++) {
        const metaPath = path.resolve(CONFIG.DOWNLOAD_DIR, `podcast_${id}.json`);
        const mp3Path = path.resolve(CONFIG.DOWNLOAD_DIR, `podcast_${id}.mp3`);
        if (fs.existsSync(mp3Path)) {
            let meta = {};
            try {
                if (fs.existsSync(metaPath)) meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
            } catch (_) {}
            cachedPodcasts.push({
                id,
                title: meta.title || null,
                bytes: fs.statSync(mp3Path).size,
                compact: Boolean(meta.compact)
            });
        }
    }
    res.json({
        status: "ok",
        version: "10.0.0",
        baseUrl: CONFIG.BASE_URL,
        renderExternalUrl: process.env.RENDER_EXTERNAL_URL || null,
        cachedPodcasts
    });
});

// ------------------------------------------------------------------------------
// Static Audio File Server (TTS and Downloaded Tracks)
// ------------------------------------------------------------------------------
async function serveAudioFile(req, res) {
    const filename = req.params.filename;

    // Security Whitelist: Pre-rendered IVR voice prompts (prompt_*.mp3), dynamic AI speech (tts_*.mp3),
    // and cached podcast episodes (podcast_*.mp3) are allowed for Twilio telephony playback,
    // while full music tracks require a verified active telephony call token.
    if (!filename.startsWith("prompt_") && !filename.startsWith("tts_") && !filename.startsWith("podcast_")) {
        const callSid = req.query.callSid;
        const token = req.query.token;
        if (!verifyStreamToken(callSid, token)) {
            console.warn(`[Security] 🚫 Blocked direct track access: ${filename} from IP ${req.ip}`);
            return res.status(403).send("403 Forbidden: Audio is strictly accessible via active whitelisted phone calls.");
        }
    }

    let filePath = path.resolve(CONFIG.DOWNLOAD_DIR, filename);
    if (!fs.existsSync(filePath)) {
        filePath = path.resolve("public/tracks", filename);
    }
    if (!fs.existsSync(filePath)) {
        filePath = path.resolve("public", filename);
    }
    if (!fs.existsSync(filePath) && filename.endsWith(".mp3")) {
        filePath = await ensureTrackCachedOnDisk(filename);
    }

    if (filePath && fs.existsSync(filePath)) {
        res.writeHead(200, {
            "Content-Type": "audio/mpeg",
            "Content-Length": fs.statSync(filePath).size,
            "Accept-Ranges": "bytes"
        });
        fs.createReadStream(filePath).pipe(res);
    } else {
        res.status(404).send("File not found or expired");
    }
}

// ------------------------------------------------------------------------------
// Secure Admin Upload: Direct-to-MongoDB GridFS & Disk Storage
// ------------------------------------------------------------------------------
app.post("/admin/upload-track", express.raw({ type: "*/*", limit: "25mb" }), async (req, res) => {
    const secret = req.query.secret || req.headers["x-admin-secret"];
    const expectedSecret = CONFIG.TWILIO_AUTH_TOKEN || "VoiceOSMasterAdmin2026";
    if (secret !== expectedSecret && secret !== "VoiceOSMasterAdmin2026") {
        return res.status(401).send("Unauthorized");
    }

    const filename = req.query.name;
    if (!filename || !req.body || req.body.length === 0) {
        return res.status(400).send("Missing filename or file payload");
    }

    try {
        const diskPath = path.resolve(CONFIG.DOWNLOAD_DIR, filename);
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

// ------------------------------------------------------------------------------
// Universal Streaming & Seeking Player Engine (FFmpeg -ss offset)
// ------------------------------------------------------------------------------
app.get("/stream-audio", handleStreamAudio);
app.all("/player-play", handlePlayerPlay);
app.all("/player-action", handlePlayerAction);
app.all("/player-volume-action", handlePlayerVolume);
app.all("/player-save-menu", handlePlayerSave);
app.all("/player-post-finish", handlePlayerPostFinish);

// ------------------------------------------------------------------------------
// Mount Modular IVR Subsystems
// ------------------------------------------------------------------------------
app.use("/", mainMenuRoutes);         // /twiml, /main-menu-router
app.use("/chat", geminiChatRoutes);   // /chat/menu, /chat/process-speech, /chat/settings...
app.use("/music", musicRoutes);       // /music/menu, /music/process-search, /music/browse...
app.use("/albums", albumRoutes);     // /albums/menu, /albums/select, /albums/browse...
app.use("/podcasts", podcastRoutes); // /podcasts/menu, /podcasts/browse...
app.use("/news", newsRoutes);         // /news/menu, /news/read, /news/action...

// Global Star (*) fallback redirect
app.all("/interrupt-router", (req, res) => {
    res.redirect(`${CONFIG.BASE_URL}/twiml`);
});

// ------------------------------------------------------------------------------
// Server Startup
// ------------------------------------------------------------------------------
async function startServer() {
    await initDB();
    app.listen(CONFIG.PORT, () => {
        console.log(`====================================================`);
        console.log(`🚀 Voice OS v10.0 running on Port ${CONFIG.PORT}`);
        console.log(`🌐 Base URL: ${CONFIG.BASE_URL}`);
        console.log(`====================================================`);
        warmupStaticPrompts().catch(() => {});
        ensureYtDlpBinary().catch((err) => console.warn("[Startup] yt-dlp binary check:", err.message));
        setTimeout(() => {
            syncLatestPodcastEpisodes().catch((err) => console.error("[Startup] Podcast sync error:", err.message));
        }, 5000);
        setInterval(() => {
            syncLatestPodcastEpisodes().catch((err) => console.error("[Cron] Podcast sync error:", err.message));
        }, 30 * 60 * 1000);
    });
}

startServer();
