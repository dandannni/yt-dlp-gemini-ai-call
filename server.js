// ==============================================================================
// Voice OS Master Server v10.0
// Universal Telephony AI Assistant, Streaming Music Engine, Podcasts & Ynet News
// ==============================================================================
import express from "express";
import path from "path";
import fs from "fs";
import { CONFIG } from "./src/config.js";
import { initDB } from "./src/db.js";
import { warmupStaticPrompts } from "./src/services/tts.js";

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

// ------------------------------------------------------------------------------
// Static Audio File Server (TTS and Downloaded Tracks)
// ------------------------------------------------------------------------------
function serveAudioFile(req, res) {
    const filename = req.params.filename;

    // Security Whitelist: Pre-rendered IVR voice prompts (prompt_*.mp3) are allowed for Twilio IVR,
    // but music tracks require a verified active telephony call token to block public internet access.
    if (!filename.startsWith("prompt_")) {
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

    if (fs.existsSync(filePath)) {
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
    });
}

startServer();
