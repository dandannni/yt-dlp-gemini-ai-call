import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import { CONFIG, normalizePhone, getGeminiKeySlotsStatus } from "../config.js";
import {
    getDatabaseStatus,
    getUser,
    getVerifiedCallers,
    addVerifiedCaller,
    removeVerifiedCaller,
    isWhatsNewEnabled,
    setWhatsNewEnabled,
    setUserPinHash,
    saveChatHistory,
    clearChatHistory,
    saveCurrentChatAsBookmark,
    deleteSavedChatByIdOrIndex,
    updateUserSettings,
    saveMusicHistory,
    saveLikedSong,
    removeLikedSong,
    addToPlaylist,
    createPlaylist,
    removeSongFromPlaylist,
    addCustomPodcast,
    removeCustomPodcast,
    getYouTubeChannels,
    addYouTubeChannel,
    removeYouTubeChannel,
    savePodcastProgress,
    clearPodcastProgress,
    getProgressSeconds,
    getVoiceNotes,
    addVoiceNote,
    editVoiceNote,
    deleteVoiceNoteMatching,
    saveTrackToGridFS,
    listGridFSTracks,
    deleteTrackFromGridFS,
    invalidateGridFSCache,
    getTrackPreviewSource,
    openTrackPreviewStream
} from "../db.js";
import { getFailureSummary, trackOutboundBytes } from "../services/logger.js";
import { ffmpegProxyArgs, warpFetch } from "../services/warp.js";
import {
    chatWithGemini,
    summarizeChatSoFar,
    getAvailableModels,
    isValidModelId,
    getTransitDirectionsSteps
} from "../services/gemini.js";
import {
    PODCAST_CATALOG,
    getPodcastEpisodes,
    getPodcastEpisodesByFeedUrl,
    searchITunesPodcasts,
    resolveDirectAudioUrl,
    searchYouTubeChannels,
    getYouTubeChannelVideos
} from "../services/podcasts.js";
import {
    searchSoundCloudTracks,
    resolveSoundCloudAudio,
    resolveYouTubeAudioStream,
    findVaultMatches
} from "../services/music.js";
import { getSpotifyTopHitsTracks, refreshSpotifyTopHits } from "../services/topHits.js";
import { DJ_MOODS, buildMoodSet } from "./djRoutes.js";
import { VOICES } from "../services/tts.js";
import {
    appMiddleware,
    checkLoginRateLimit,
    clearFailedLogin,
    clearSessionCookie,
    getClientIp,
    hashPin,
    isAuthorizedPhone,
    isValidPin,
    recordFailedLogin,
    setSessionCookie,
    verifyLoginPin
} from "../middleware/appAuth.js";

const router = express.Router();
const APP_HTML_PATH = path.resolve("public/app.html");
const MAX_PREVIEW_TOTAL_BYTES = 512 * 1024; // 512 KB hard cap per previewed track
const MAX_PREVIEW_CHUNK_BYTES = 256 * 1024; // 256 KB max per Range chunk

let activeUploadTranscode = Promise.resolve();
const proxyStreamTokens = new Map(); // token -> { streamUrl, expiresAt }

function issueProxyStreamToken(streamUrl) {
    const now = Date.now();
    for (const [k, v] of proxyStreamTokens.entries()) {
        if (v.expiresAt < now) proxyStreamTokens.delete(k);
    }
    while (proxyStreamTokens.size >= 40) {
        const oldest = proxyStreamTokens.keys().next().value;
        proxyStreamTokens.delete(oldest);
    }
    const token = crypto.randomBytes(12).toString("hex");
    proxyStreamTokens.set(token, {
        streamUrl,
        expiresAt: now + 15 * 60 * 1000
    });
    return token;
}

function asyncHandler(fn) {
    return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function resolveTargetPhone(req) {
    const requested = req.query?.phone ?? req.body?.phone;
    if (requested === undefined || requested === null || String(requested).trim() === "") {
        return req.appUser.phone;
    }
    const norm = normalizePhone(requested);
    if (!norm || !isAuthorizedPhone(norm)) {
        const err = new Error("Requested phone is not an authorized caller");
        err.status = 403;
        throw err;
    }
    return norm;
}

export function sanitizeTrackFilename(rawName) {
    const str = String(rawName || "").trim();
    if (!str || str.length > 160 || /[\\/\0]|\.\./.test(str)) {
        return null;
    }
    const base = path.basename(str).toLowerCase();
    const withoutExt = base.replace(/\.(mp3|wav|m4a|aac|ogg|flac|opus|webm|mp4)$/i, "");
    let stem = withoutExt
        .replace(/[^a-z0-9_]+/g, "_")
        .replace(/_+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 80);

    if (!stem) return null;
    // Prevent colliding with public IVR prompt/TTS/podcast prefixes in serveAudioFile()
    if (/^(prompt|tts|podcast|upload)_/.test(stem)) {
        stem = `track_${stem}`.slice(0, 80);
    }
    return `${stem}.mp3`;
}

function normalizeAudioWithFfmpeg(inputPath, outputPath) {
    return new Promise((resolve, reject) => {
        const args = [
            "-y",
            "-i", inputPath,
            "-vn",
            "-ac", "1",
            "-ar", "22050",
            "-c:a", "libmp3lame",
            "-b:a", "64k",
            outputPath
        ];
        const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        let settled = false;

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill("SIGKILL"); } catch (_) {}
            reject(new Error("FFmpeg normalization timed out after 60s"));
        }, 60000);

        child.stderr.on("data", (chunk) => {
            stderr = (stderr + chunk.toString()).slice(-1024);
        });
        child.on("error", (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(new Error(`FFmpeg spawn error: ${err.message}`));
        });
        child.on("close", (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (code !== 0) {
                return reject(new Error(`FFmpeg failed (exit ${code}): ${stderr.slice(-200)}`));
            }
            resolve();
        });
    });
}

function runSerializedTranscode(task) {
    const next = activeUploadTranscode.then(task, task);
    activeUploadTranscode = next.catch(() => {});
    return next;
}

function isPrivateIpLiteral(ip) {
    const clean = String(ip || "").replace(/^\[|\]$/g, "").toLowerCase();
    if (!clean) return true;
    if (clean.startsWith("::ffff:")) {
        return isPrivateIpLiteral(clean.slice(7));
    }
    const kind = net.isIP(clean);
    if (kind === 4) {
        const parts = clean.split(".").map(Number);
        if (parts.length !== 4 || parts.some(Number.isNaN)) return true;
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        return false;
    }
    if (kind === 6) {
        if (clean === "::1" || clean === "::") return true;
        if (clean.startsWith("fe80:") || clean.startsWith("fc") || clean.startsWith("fd")) return true;
        return false;
    }
    return false;
}

function isSafeExternalUrl(raw) {
    try {
        const u = new URL(String(raw || "").trim());
        if (u.protocol !== "http:" && u.protocol !== "https:") return false;
        const host = u.hostname.toLowerCase();
        if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) {
            return false;
        }
        if (net.isIP(host.replace(/^\[|\]$/g, ""))) {
            return !isPrivateIpLiteral(host);
        }
        return true;
    } catch (_) {
        return false;
    }
}

function isAllowedSoundCloudHost(raw) {
    if (!isSafeExternalUrl(raw)) return false;
    try {
        const host = new URL(raw).hostname.toLowerCase();
        return host === "soundcloud.com"
            || host.endsWith(".soundcloud.com")
            || host.endsWith(".sndcdn.com")
            || host === "sndcdn.com";
    } catch (_) {
        return false;
    }
}

function buildLastConversation(user) {
    if (Array.isArray(user?.chat_history) && user.chat_history.length > 0) {
        return {
            source: "live",
            id: null,
            title: "Latest Active Conversation",
            saved_at: user.updated_at || null,
            turnCount: user.chat_history.length,
            turns: user.chat_history
        };
    }
    if (Array.isArray(user?.saved_chats) && user.saved_chats.length > 0) {
        const latest = user.saved_chats[0];
        return {
            source: "saved",
            id: latest.id || null,
            title: latest.title || "Saved Conversation",
            saved_at: latest.saved_at || null,
            turnCount: Array.isArray(latest.turns) ? latest.turns.length : 0,
            turns: latest.turns || []
        };
    }
    return null;
}

// ------------------------------------------------------------------------------
// Static Mobile Dashboard HTML (explicitly avoids exposing public/tracks/)
// ------------------------------------------------------------------------------
router.get("/", asyncHandler(async (req, res) => {
    if (!fs.existsSync(APP_HTML_PATH)) {
        return res.status(404).send("Dashboard UI not found");
    }
    const stat = fs.statSync(APP_HTML_PATH);
    const etag = `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    if (req.headers["if-none-match"] === etag) {
        return res.status(304).end();
    }
    const htmlBuf = fs.readFileSync(APP_HTML_PATH);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "private, no-cache");
    res.setHeader("ETag", etag);
    trackOutboundBytes(htmlBuf.length);
    res.send(htmlBuf);
}));

// ------------------------------------------------------------------------------
// Auth Routes
// ------------------------------------------------------------------------------
router.post("/login", asyncHandler(async (req, res) => {
    const ip = getClientIp(req);
    const normPhone = normalizePhone(req.body?.phone);
    const pin = String(req.body?.pin || "").trim();

    const rate = checkLoginRateLimit(ip, normPhone);
    if (rate.limited) {
        return res.status(429).json({
            error: `Too many failed attempts. Try again in ${rate.retryAfterSeconds}s.`,
            retryAfterSeconds: rate.retryAfterSeconds
        });
    }

    if (!normPhone || !isAuthorizedPhone(normPhone) || !pin) {
        recordFailedLogin(ip, normPhone);
        return res.status(401).json({ error: "Invalid phone number or PIN" });
    }

    const valid = await verifyLoginPin(normPhone, pin);
    if (!valid) {
        recordFailedLogin(ip, normPhone);
        return res.status(401).json({ error: "Invalid phone number or PIN" });
    }

    clearFailedLogin(ip, normPhone);
    setSessionCookie(req, res, normPhone);
    res.json({ ok: true, phone: normPhone });
}));

router.post("/logout", (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
});

router.get("/api/me", appMiddleware, asyncHandler(async (req, res) => {
    const user = await getUser(req.appUser.phone);
    res.json({
        phone: req.appUser.phone,
        callers: getVerifiedCallers(),
        whatsNewEnabled: isWhatsNewEnabled(),
        settings: user.settings || {},
        ...getDatabaseStatus()
    });
}));

router.put("/api/pin", appMiddleware, asyncHandler(async (req, res) => {
    const newPin = String(req.body?.pin || "").trim();
    if (!isValidPin(newPin)) {
        return res.status(400).json({ error: "Admin code must be 4 to 32 characters (letters, numbers, or basic symbols)" });
    }
    const targetPhone = req.body?.phone ? normalizePhone(req.body.phone) : req.appUser.phone;
    if (!targetPhone || !isAuthorizedPhone(targetPhone)) {
        return res.status(403).json({ error: "Target phone is not authorized" });
    }
    const record = hashPin(newPin);
    await setUserPinHash(targetPhone, record);
    res.json({ ok: true, phone: targetPhone });
}));

// ------------------------------------------------------------------------------
// Status, Telemetry & Settings
// ------------------------------------------------------------------------------
router.get("/api/status", appMiddleware, asyncHandler(async (req, res) => {
    const targetPhone = resolveTargetPhone(req);
    const user = await getUser(targetPhone);
    const summary = getFailureSummary(100);
    const mem = process.memoryUsage();
    res.json({
        status: "ok",
        version: "10.1.0",
        baseUrl: CONFIG.BASE_URL,
        ...getDatabaseStatus(),
        whatsNewEnabled: isWhatsNewEnabled(),
        callers: getVerifiedCallers(),
        ...summary,
        runtime: {
            nodeVersion: process.version,
            platform: process.platform,
            uptimeSeconds: Math.round(process.uptime()),
            memoryRssMB: Number((mem.rss / (1024 * 1024)).toFixed(1)),
            heapUsedMB: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
            geminiKeysCount: CONFIG.GEMINI_KEYS.length,
            geminiKeySlots: getGeminiKeySlotsStatus(),
            twilioConfigured: Boolean(CONFIG.TWILIO_ACCOUNT_SID && CONFIG.TWILIO_AUTH_TOKEN)
        },
        userSummary: {
            phone: targetPhone,
            language: user.settings?.language || "en",
            settings: user.settings || {},
            last_podcast: user.last_podcast || null,
            last_conversation: buildLastConversation(user),
            notesCount: Array.isArray(user.voice_notes) ? user.voice_notes.length : 0,
            savedChatsCount: Array.isArray(user.saved_chats) ? user.saved_chats.length : 0,
            chatTurnsCount: Array.isArray(user.chat_history) ? user.chat_history.length : 0,
            customPodcastsCount: Array.isArray(user.custom_podcasts) ? user.custom_podcasts.length : 0,
            likesCount: Array.isArray(user.likes) ? user.likes.length : 0,
            musicHistoryCount: Array.isArray(user.music_history) ? user.music_history.length : 0,
            playlistsCount: user.playlists ? Object.keys(user.playlists).length : 0
        }
    });
}));

router.post("/api/settings/whats-new", appMiddleware, asyncHandler(async (req, res) => {
    if (typeof req.body?.enabled !== "boolean") {
        return res.status(400).json({ error: "Body must include boolean 'enabled'" });
    }
    const settings = await setWhatsNewEnabled(req.body.enabled);
    res.json({ ok: true, ...settings });
}));

// ------------------------------------------------------------------------------
// Caller Whitelist Management
// ------------------------------------------------------------------------------
router.get("/api/callers", appMiddleware, (req, res) => {
    res.json({
        callers: getVerifiedCallers(),
        currentUser: req.appUser.phone
    });
});

router.post("/api/callers", appMiddleware, asyncHandler(async (req, res) => {
    const result = await addVerifiedCaller(req.body?.phone);
    res.json({ ok: true, ...result });
}));

router.delete("/api/callers", appMiddleware, asyncHandler(async (req, res) => {
    const rawPhone = req.body?.phone || req.query?.phone;
    const norm = normalizePhone(rawPhone);
    if (!norm) {
        return res.status(400).json({ error: "Invalid phone number format" });
    }
    if (norm === req.appUser.phone) {
        return res.status(400).json({ error: "Cannot remove your own active session phone number" });
    }
    const result = await removeVerifiedCaller(norm);
    res.json({ ok: true, ...result });
}));

// ------------------------------------------------------------------------------
// Voice Notes & Chats CRUD
// ------------------------------------------------------------------------------
router.get("/api/notes", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const notes = await getVoiceNotes(phone);
    res.json({ phone, notes, maxNotes: 30 });
}));

router.post("/api/notes", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const text = String(req.body?.text || "").trim();
    if (!text) {
        return res.status(400).json({ error: "Note text cannot be empty" });
    }
    const user = await addVoiceNote(phone, text);
    res.json({ ok: true, phone, notes: user?.voice_notes || [] });
}));

router.put("/api/notes", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const index = Number(req.body?.index);
    const createdAt = req.body?.createdAt ?? null;
    const text = String(req.body?.text || "").trim();
    if (!text) {
        return res.status(400).json({ error: "Note text cannot be empty" });
    }
    const result = await editVoiceNote(phone, index, text, createdAt);
    if (!result.updated) {
        return res.status(404).json({ error: "Voice note not found" });
    }
    res.json({ ok: true, phone, notes: result.voice_notes });
}));

router.delete("/api/notes", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const index = Number(req.body?.index ?? req.query?.index);
    const createdAt = req.body?.createdAt ?? req.query?.createdAt ?? null;
    const result = await deleteVoiceNoteMatching(phone, index, createdAt);
    if (!result.deleted) {
        return res.status(404).json({ error: "Voice note not found" });
    }
    res.json({ ok: true, phone, notes: result.voice_notes });
}));

router.get("/api/chats", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const user = await getUser(phone);
    const availableModels = await getAvailableModels();
    res.json({
        phone,
        chat_history: user.chat_history || [],
        saved_chats: user.saved_chats || [],
        last_conversation: buildLastConversation(user),
        settings: user.settings || {},
        availableModels,
        voices: VOICES,
        keysConfigured: CONFIG.GEMINI_KEYS.length,
        geminiKeySlots: getGeminiKeySlotsStatus()
    });
}));

router.get("/api/chat", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const user = await getUser(phone);
    const availableModels = await getAvailableModels();
    res.json({
        phone,
        chat_history: user.chat_history || [],
        saved_chats: user.saved_chats || [],
        last_conversation: buildLastConversation(user),
        settings: user.settings || {},
        availableModels,
        voices: VOICES,
        keysConfigured: CONFIG.GEMINI_KEYS.length,
        geminiKeySlots: getGeminiKeySlotsStatus()
    });
}));

router.post("/api/chat", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const message = String(req.body?.message || "").trim();
    if (!message) {
        return res.status(400).json({ error: "Message cannot be empty" });
    }
    if (message.length > 2000) {
        return res.status(400).json({ error: "Message exceeds 2000 character limit" });
    }
    const result = await chatWithGemini(phone, message, null, {
        webMode: true,
        searchMode: req.body?.searchMode
    });
    const user = await getUser(phone);
    res.json({
        ...result,
        phone,
        chat_history: user.chat_history || [],
        last_conversation: buildLastConversation(user)
    });
}));

router.post("/api/transit", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const query = String(req.body?.query || "").trim();
    if (!query || query.length > 300) {
        return res.status(400).json({ error: "Enter a valid transit or route query (1-300 chars)" });
    }
    const user = await getUser(phone);
    const lang = user.settings?.language === "he" ? "he" : "en";
    const steps = await getTransitDirectionsSteps(query, lang, user.settings?.model);
    res.json({ query, lang, steps });
}));

router.post("/api/chat/save", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const userBefore = await getUser(phone);
    if (!userBefore.chat_history || userBefore.chat_history.length === 0) {
        return res.status(400).json({ error: "No active conversation turns to save" });
    }
    const title = String(req.body?.title || "").trim().slice(0, 60);
    const updated = await saveCurrentChatAsBookmark(phone, title || undefined);
    res.json({
        ok: true,
        phone,
        saved_chats: updated.saved_chats || [],
        last_conversation: buildLastConversation(updated)
    });
}));

router.post("/api/chat/summarize", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const summary = await summarizeChatSoFar(phone);
    res.json({ phone, summary });
}));

router.post("/api/chat/resume", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const user = await getUser(phone);
    const saved = user.saved_chats || [];
    const idOrIndex = req.body?.id ?? req.body?.index;
    let target = null;
    if (idOrIndex !== undefined && idOrIndex !== null && String(idOrIndex).trim() !== "") {
        const str = String(idOrIndex).trim();
        target = saved.find(c => String(c.id) === str)
            || (/^\d+$/.test(str) ? saved[parseInt(str, 10)] : null);
    } else if (saved.length > 0) {
        target = saved[0];
    }
    if (!target || !Array.isArray(target.turns) || target.turns.length === 0) {
        return res.status(404).json({ error: "Saved conversation not found" });
    }
    await clearChatHistory(phone);
    for (const t of target.turns.slice(-16)) {
        const text = (t.parts || []).map(p => p.text || "").join("\n").trim();
        if (text) await saveChatHistory(phone, t.role, text);
    }
    const refreshed = await getUser(phone);
    res.json({
        ok: true,
        phone,
        title: target.title || "Saved Conversation",
        chat_history: refreshed.chat_history || [],
        last_conversation: buildLastConversation(refreshed)
    });
}));

router.patch("/api/settings/ai", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const patch = {};
    const b = req.body || {};
    if (b.language === "en" || b.language === "he") patch.language = b.language;
    if (b.model && isValidModelId(b.model)) patch.model = String(b.model).replace(/^models\//, "").trim();
    if (["default", "tutor", "brief"].includes(b.system_prompt_preset)) {
        patch.system_prompt_preset = b.system_prompt_preset;
    }
    const allowedEnVoices = Object.values(VOICES.ENGLISH);
    const allowedHeVoices = Object.values(VOICES.HEBREW);
    if (b.english_voice && allowedEnVoices.includes(b.english_voice)) {
        patch.english_voice = b.english_voice;
    }
    if (b.hebrew_voice && allowedHeVoices.includes(b.hebrew_voice)) {
        patch.hebrew_voice = b.hebrew_voice;
    }
    if (b.podcast_speed !== undefined) {
        const spd = Number(b.podcast_speed);
        if ([1, 1.25, 1.5, 2].includes(spd)) patch.podcast_speed = spd;
    }
    if (b.web_search === "on" || b.web_search === "off") patch.web_search = b.web_search;
    if (typeof b.hide_albums_menu === "boolean") patch.hide_albums_menu = b.hide_albums_menu;
    if (typeof b.whats_new_enabled === "boolean") {
        patch.whats_new_enabled = b.whats_new_enabled;
        await setWhatsNewEnabled(b.whats_new_enabled);
    }
    if (b.search_engine === "scsearch6:" || b.search_engine === "ytsearch1:") {
        patch.search_engine = b.search_engine;
    }
    if (b.tts_speed && ["-20%", "-10%", "+0%", "+10%", "+20%", "+30%"].includes(b.tts_speed)) {
        patch.tts_speed = b.tts_speed;
    }
    if (Object.keys(patch).length === 0) {
        return res.status(400).json({ error: "No valid settings fields provided" });
    }
    const updated = await updateUserSettings(phone, patch);
    res.json({ ok: true, phone, settings: updated.settings || {} });
}));

router.get("/api/library", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const user = await getUser(phone);
    res.json({
        phone,
        likes: user.likes || [],
        playlists: user.playlists || {},
        music_history: user.music_history || []
    });
}));

router.delete("/api/chats", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const target = String(req.body?.target || req.query?.target || "").trim();
    if (target === "history") {
        const user = await clearChatHistory(phone);
        return res.json({
            ok: true,
            phone,
            chat_history: user.chat_history || [],
            saved_chats: user.saved_chats || []
        });
    }
    if (target === "saved") {
        const idOrIndex = req.body?.id ?? req.query?.id ?? req.body?.index ?? req.query?.index;
        const result = await deleteSavedChatByIdOrIndex(phone, idOrIndex);
        if (!result.deleted) {
            return res.status(404).json({ error: "Saved chat not found" });
        }
        const user = await getUser(phone);
        return res.json({
            ok: true,
            phone,
            chat_history: user.chat_history || [],
            saved_chats: result.saved_chats
        });
    }
    res.status(400).json({ error: "Specify target='history' or target='saved'" });
}));

// ------------------------------------------------------------------------------
// Music Library (GridFS List, Delete, Upload w/ FFmpeg, Capped Preview)
// ------------------------------------------------------------------------------
router.get("/api/tracks", appMiddleware, asyncHandler(async (req, res) => {
    const tracks = await listGridFSTracks();
    res.json({ tracks, ...getDatabaseStatus() });
}));

router.delete("/api/tracks", appMiddleware, asyncHandler(async (req, res) => {
    const target = req.body?.id || req.query?.id || req.body?.filename || req.query?.filename;
    if (!target) {
        return res.status(400).json({ error: "Missing track id or filename" });
    }
    const result = await deleteTrackFromGridFS(target);
    if (result.deletedCount === 0) {
        return res.status(404).json({ error: "Track not found" });
    }
    const tracks = await listGridFSTracks();
    res.json({ ok: true, ...result, tracks });
}));

router.post(
    "/api/upload",
    appMiddleware,
    express.raw({ type: "*/*", limit: "25mb" }),
    asyncHandler(async (req, res) => {
        const rawName = req.query.name || req.headers["x-file-name"];
        const filename = sanitizeTrackFilename(rawName);
        if (!filename) {
            return res.status(400).json({ error: "Invalid or missing track filename" });
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            return res.status(400).json({ error: "Missing audio payload" });
        }

        const shouldNormalize = req.query.normalize !== "0" && req.query.normalize !== "false";
        const originalBytes = req.body.length;

        const result = await runSerializedTranscode(async () => {
            const uid = `${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
            const inPath = path.resolve(CONFIG.DOWNLOAD_DIR, `upload_in_${uid}.tmp`);
            const outPath = path.resolve(CONFIG.DOWNLOAD_DIR, `upload_out_${uid}.mp3`);

            try {
                let finalBuffer = req.body;
                if (shouldNormalize) {
                    fs.writeFileSync(inPath, req.body);
                    await normalizeAudioWithFfmpeg(inPath, outPath);
                    if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
                        throw new Error("Normalized MP3 output was empty");
                    }
                    finalBuffer = fs.readFileSync(outPath);
                }

                // Clear any stale cached copy on disk before storing updated version
                const staleDiskPath = path.resolve(CONFIG.DOWNLOAD_DIR, filename);
                if (fs.existsSync(staleDiskPath)) {
                    try { fs.unlinkSync(staleDiskPath); } catch (_) {}
                }

                const { mongoConnected } = getDatabaseStatus();
                let storage = "gridfs";
                if (mongoConnected) {
                    await saveTrackToGridFS(filename, finalBuffer);
                } else {
                    fs.writeFileSync(staleDiskPath, finalBuffer);
                    invalidateGridFSCache();
                    storage = "local";
                }

                console.log(`[App] 💾 Uploaded track "${filename}" (${finalBuffer.length} bytes, normalized=${shouldNormalize}, storage=${storage})`);
                return {
                    success: true,
                    filename,
                    bytes: finalBuffer.length,
                    originalBytes,
                    normalized: shouldNormalize,
                    storage
                };
            } finally {
                for (const tmpPath of [inPath, outPath]) {
                    if (fs.existsSync(tmpPath)) {
                        try { fs.unlinkSync(tmpPath); } catch (_) {}
                    }
                }
            }
        });

        res.json(result);
    })
);

router.get("/api/tracks/:filename/preview", appMiddleware, asyncHandler(async (req, res) => {
    const rawName = String(req.params.filename || "");
    const safeName = path.basename(rawName);
    if (!safeName || safeName !== rawName || /[\\/\0]|\.\./.test(safeName) || !safeName.endsWith(".mp3")) {
        return res.status(400).json({ error: "Invalid track filename" });
    }

    const source = await getTrackPreviewSource(safeName);
    if (!source) {
        return res.status(404).json({ error: "Track not found" });
    }

    const cappedTotal = Math.min(source.size, MAX_PREVIEW_TOTAL_BYTES);
    const range = req.headers.range;

    if (range) {
        const match = /^bytes=(\d+)-(\d*)$/i.exec(range.trim());
        if (!match) {
            res.setHeader("Content-Range", `bytes */${cappedTotal}`);
            return res.status(416).end();
        }
        const start = parseInt(match[1], 10);
        const requestedEnd = match[2] ? parseInt(match[2], 10) : cappedTotal - 1;
        if (Number.isNaN(start) || start < 0 || start >= cappedTotal || requestedEnd < start) {
            res.setHeader("Content-Range", `bytes */${cappedTotal}`);
            return res.status(416).end();
        }
        const end = Math.min(requestedEnd, start + MAX_PREVIEW_CHUNK_BYTES - 1, cappedTotal - 1);
        const chunkSize = (end - start) + 1;

        res.writeHead(206, {
            "Content-Range": `bytes ${start}-${end}/${cappedTotal}`,
            "Accept-Ranges": "bytes",
            "Content-Length": chunkSize,
            "Content-Type": "audio/mpeg",
            "Cache-Control": "private, max-age=300"
        });
        trackOutboundBytes(chunkSize);
        const stream = openTrackPreviewStream(source, start, end);
        req.on("close", () => stream.destroy());
        stream.on("error", () => { if (!res.writableEnded) res.end(); });
        return stream.pipe(res);
    }

    res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Content-Length": cappedTotal,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=300"
    });
    trackOutboundBytes(cappedTotal);
    const stream = openTrackPreviewStream(source, 0, cappedTotal - 1);
    req.on("close", () => stream.destroy());
    stream.on("error", () => { if (!res.writableEnded) res.end(); });
    stream.pipe(res);
}));

// ------------------------------------------------------------------------------
// Podcasts Browser, Playback Resolution, Resume Sync & iTunes Discovery
// ------------------------------------------------------------------------------
router.get("/api/podcasts/catalog", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const user = await getUser(phone);
    res.json({
        phone,
        builtIn: PODCAST_CATALOG,
        custom: user.custom_podcasts || [],
        last_podcast: user.last_podcast || null,
        podcast_progress: user.podcast_progress || {},
        podcast_speed: user.settings?.podcast_speed || 1.0
    });
}));

router.get("/api/podcasts/episodes", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const user = await getUser(phone);
    const id = req.query?.id;
    const feedUrl = req.query?.feedUrl;
    let rawEpisodes = [];

    if (id !== undefined && String(id).trim() !== "") {
        rawEpisodes = await getPodcastEpisodes(id);
    } else if (feedUrl) {
        if (!isSafeExternalUrl(feedUrl)) {
            return res.status(400).json({ error: "Invalid or blocked podcast feed URL" });
        }
        rawEpisodes = await getPodcastEpisodesByFeedUrl(String(feedUrl), String(req.query?.title || "Podcast"));
    } else {
        return res.status(400).json({ error: "Provide podcast id or feedUrl" });
    }

    const progressMap = user.podcast_progress || {};
    const episodes = rawEpisodes.map(ep => ({
        ...ep,
        savedOffset: getProgressSeconds(progressMap[ep.guid])
    }));
    res.json({ phone, episodes });
}));

router.get("/api/podcasts/search", appMiddleware, asyncHandler(async (req, res) => {
    const q = String(req.query?.q || "").trim();
    if (!q) return res.status(400).json({ error: "Missing search query" });
    const results = await searchITunesPodcasts(q, 8);
    res.json({ query: q, results });
}));

router.post("/api/podcasts/subscribe", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const title = String(req.body?.title || "").trim();
    const artist = String(req.body?.artist || "").trim();
    const feedUrl = String(req.body?.feedUrl || "").trim();
    if (!title || !isSafeExternalUrl(feedUrl)) {
        return res.status(400).json({ error: "Valid podcast title and feedUrl required" });
    }
    const updated = await addCustomPodcast(phone, { title, artist, feedUrl });
    res.json({ ok: true, custom: updated?.custom_podcasts || [] });
}));

router.delete("/api/podcasts/subscribe", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const index = Number(req.body?.index ?? req.query?.index);
    const updated = await removeCustomPodcast(phone, index);
    res.json({ ok: true, custom: updated?.custom_podcasts || [] });
}));

router.post("/api/podcasts/resolve", appMiddleware, asyncHandler(async (req, res) => {
    const audioUrl = String(req.body?.audioUrl || "").trim();
    if (!isSafeExternalUrl(audioUrl)) {
        return res.status(400).json({ error: "Invalid audioUrl" });
    }
    const directUrl = await resolveDirectAudioUrl(audioUrl);
    res.json({
        directUrl,
        proxyUrl: `/app/api/podcasts/stream?url=${encodeURIComponent(directUrl)}`
    });
}));

router.post("/api/podcasts/progress", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const { episodeKey, offsetSeconds, title, podcastTitle, audioUrl, podcastId, feedUrl, completed } = req.body || {};
    if (!episodeKey) return res.status(400).json({ error: "Missing episodeKey" });
    let user;
    if (completed) {
        user = await clearPodcastProgress(phone, String(episodeKey));
    } else {
        user = await savePodcastProgress(phone, String(episodeKey), Number(offsetSeconds) || 0, {
            title,
            podcastTitle,
            audioUrl,
            podcastId,
            feedUrl
        });
    }
    if (!user) user = await getUser(phone);
    res.json({
        ok: true,
        last_podcast: user.last_podcast || null,
        podcast_progress: user.podcast_progress || {}
    });
}));

// Fallback HTTP Range proxy for podcast hosts with mixed-content or hotlink blocks (capped 1 MB per chunk)
router.get("/api/podcasts/stream", appMiddleware, asyncHandler(async (req, res) => {
    const targetUrl = String(req.query?.url || "").trim();
    if (!isSafeExternalUrl(targetUrl)) {
        return res.status(400).json({ error: "Invalid or blocked stream URL" });
    }
    const headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    };
    if (req.headers.range) {
        const m = /^bytes=(\d+)-(\d*)$/i.exec(req.headers.range.trim());
        if (m) {
            const start = parseInt(m[1], 10);
            const maxChunkEnd = start + (1024 * 1024) - 1;
            const reqEnd = m[2] ? Math.min(parseInt(m[2], 10), maxChunkEnd) : maxChunkEnd;
            headers.Range = `bytes=${start}-${Math.max(start, reqEnd)}`;
        }
    } else {
        headers.Range = "bytes=0-1048575";
    }

    const ctrl = new AbortController();
    req.on("close", () => { try { ctrl.abort(); } catch (_) {} });
    const upstream = await warpFetch(targetUrl, {
        headers,
        redirect: "follow",
        signal: ctrl.signal
    });
    if (!upstream.ok && upstream.status !== 206) {
        return res.status(502).json({ error: `Upstream audio returned HTTP ${upstream.status}` });
    }
    const outHeaders = {
        "Content-Type": upstream.headers.get("content-type") || "audio/mpeg",
        "Accept-Ranges": upstream.headers.get("accept-ranges") || "bytes",
        "Cache-Control": "private, max-age=120"
    };
    const cr = upstream.headers.get("content-range");
    const cl = upstream.headers.get("content-length");
    if (cr) outHeaders["Content-Range"] = cr;
    if (cl) outHeaders["Content-Length"] = cl;
    res.writeHead(upstream.status === 206 ? 206 : 200, outHeaders);

    if (!upstream.body) return res.end();
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on("data", (chunk) => trackOutboundBytes(chunk.length));
    nodeStream.on("error", () => { if (!res.writableEnded) res.end(); });
    req.on("close", () => nodeStream.destroy());
    nodeStream.pipe(res);
}));

// ------------------------------------------------------------------------------
// SoundCloud Search, Vault Fallback, Resolution, Likes & Playlists
// ------------------------------------------------------------------------------
router.get("/api/tracks/:filename/stream", appMiddleware, asyncHandler(async (req, res) => {
    const rawName = String(req.params.filename || "");
    const safeName = path.basename(rawName);
    if (!safeName || safeName !== rawName || /[\\/\0]|\.\./.test(safeName) || !safeName.endsWith(".mp3")) {
        return res.status(400).json({ error: "Invalid track filename" });
    }
    const source = await getTrackPreviewSource(safeName);
    if (!source) return res.status(404).json({ error: "Track not found" });

    const totalSize = source.size;
    const range = req.headers.range;
    if (range) {
        const match = /^bytes=(\d+)-(\d*)$/i.exec(range.trim());
        if (!match) {
            res.setHeader("Content-Range", `bytes */${totalSize}`);
            return res.status(416).end();
        }
        const start = parseInt(match[1], 10);
        const requestedEnd = match[2] ? parseInt(match[2], 10) : totalSize - 1;
        if (Number.isNaN(start) || start < 0 || start >= totalSize || requestedEnd < start) {
            res.setHeader("Content-Range", `bytes */${totalSize}`);
            return res.status(416).end();
        }
        const end = Math.min(requestedEnd, start + MAX_PREVIEW_CHUNK_BYTES - 1, totalSize - 1);
        const chunkSize = (end - start) + 1;
        res.writeHead(206, {
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
            "Accept-Ranges": "bytes",
            "Content-Length": chunkSize,
            "Content-Type": "audio/mpeg",
            "Cache-Control": "private, max-age=300"
        });
        trackOutboundBytes(chunkSize);
        const stream = openTrackPreviewStream(source, start, end);
        req.on("close", () => stream.destroy());
        stream.on("error", () => { if (!res.writableEnded) res.end(); });
        return stream.pipe(res);
    }

    res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Content-Length": totalSize,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=300"
    });
    trackOutboundBytes(totalSize);
    const stream = openTrackPreviewStream(source, 0, totalSize - 1);
    req.on("close", () => stream.destroy());
    stream.on("error", () => { if (!res.writableEnded) res.end(); });
    stream.pipe(res);
}));

router.get("/api/music/soundcloud/search", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const q = String(req.query?.q || "").trim();
    if (!q) return res.status(400).json({ error: "Missing SoundCloud search query" });
    const [vaultMatches, scOutcome, user] = await Promise.all([
        findVaultMatches(q, 5),
        searchSoundCloudTracks(q, 8).catch((err) => ({ _err: err.message })),
        getUser(phone)
    ]);
    const results = Array.isArray(scOutcome) ? scOutcome : [];
    const searchError = scOutcome && scOutcome._err ? scOutcome._err : null;
    res.json({
        query: q,
        vaultMatches,
        results,
        searchError,
        likes: user.likes || [],
        music_history: user.music_history || [],
        playlists: Object.keys(user.playlists || {})
    });
}));

router.post("/api/music/soundcloud/resolve", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const rawUrl = String(req.body?.url || "").trim();
    const rawTitle = String(req.body?.title || "").trim();
    if (rawUrl && !isAllowedSoundCloudHost(rawUrl)) {
        return res.status(400).json({ error: "Only SoundCloud URLs are allowed" });
    }
    if (!rawUrl && !rawTitle) {
        return res.status(400).json({ error: "Provide SoundCloud track URL or title" });
    }
    const resolved = await resolveSoundCloudAudio(rawUrl || rawTitle, rawTitle);
    await saveMusicHistory(phone, resolved.title || rawTitle || rawUrl);

    if (resolved.source === "vault" && resolved.vaultFilename) {
        return res.json({
            ...resolved,
            streamUrl: `/app/api/tracks/${encodeURIComponent(resolved.vaultFilename)}/stream`,
            fallbackProxyUrl: null
        });
    }

    const token = issueProxyStreamToken(resolved.streamUrl);
    const proxyUrl = `/app/api/music/proxy-stream/${token}`;
    res.json({
        ...resolved,
        streamUrl: resolved.source === "youtube" ? proxyUrl : resolved.streamUrl,
        fallbackProxyUrl: proxyUrl
    });
}));

function streamFfmpegMp3(req, res, inputUrl) {
    res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "no-store",
        "Transfer-Encoding": "chunked"
    });
    const ff = spawn("ffmpeg", [
        "-y",
        ...ffmpegProxyArgs(inputUrl),
        "-i", inputUrl,
        "-vn",
        "-t", "240",
        "-ac", "1",
        "-ar", "22050",
        "-c:a", "libmp3lame",
        "-b:a", "64k",
        "-f", "mp3",
        "pipe:1"
    ], { stdio: ["ignore", "pipe", "ignore"] });

    req.on("close", () => { try { ff.kill("SIGKILL"); } catch (_) {} });
    ff.stdout.on("data", (chunk) => {
        trackOutboundBytes(chunk.length);
        if (!res.writableEnded) res.write(chunk);
    });
    ff.on("close", () => { if (!res.writableEnded) res.end(); });
    ff.on("error", () => { if (!res.writableEnded) res.end(); });
}

// FFmpeg 64kbps mono stream proxy using server-issued token (handles HLS SoundCloud & YouTube fallback safely)
router.get("/api/music/proxy-stream/:token", appMiddleware, asyncHandler(async (req, res) => {
    const entry = proxyStreamTokens.get(String(req.params.token || ""));
    if (!entry || entry.expiresAt < Date.now() || !isSafeExternalUrl(entry.streamUrl)) {
        return res.status(404).json({ error: "Stream session expired or invalid" });
    }
    streamFfmpegMp3(req, res, entry.streamUrl);
}));

// Keep legacy /soundcloud/stream alias for compatibility
router.get("/api/music/soundcloud/stream", appMiddleware, asyncHandler(async (req, res) => {
    const targetUrl = String(req.query?.url || "").trim();
    if (!isAllowedSoundCloudHost(targetUrl)) {
        return res.status(400).json({ error: "Invalid SoundCloud URL" });
    }
    const resolved = targetUrl.includes("sndcdn.com")
        ? { streamUrl: targetUrl }
        : await resolveSoundCloudAudio(targetUrl);

    if (!isSafeExternalUrl(resolved.streamUrl)) {
        return res.status(400).json({ error: "Resolved stream host is not allowed" });
    }
    streamFfmpegMp3(req, res, resolved.streamUrl);
}));

router.post("/api/music/like", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const title = String(req.body?.title || "").trim();
    if (!title) return res.status(400).json({ error: "Missing song title" });
    const user = await saveLikedSong(phone, title);
    res.json({ ok: true, likes: user.likes || [] });
}));

router.delete("/api/music/like", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const title = String(req.body?.title ?? req.query?.title ?? "").trim();
    if (!title) return res.status(400).json({ error: "Missing song title" });
    const user = await removeLikedSong(phone, title);
    res.json({ ok: true, likes: user.likes || [] });
}));

router.post("/api/music/playlists/create", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const clean = String(req.body?.name || "").trim().slice(0, 40);
    if (!clean) return res.status(400).json({ error: "Missing playlist name" });
    const user = await createPlaylist(phone, clean);
    res.json({ ok: true, name: clean, playlists: user.playlists || {} });
}));

router.post("/api/music/playlist", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const playlistName = String(req.body?.playlistName || "Favorites").trim();
    const title = String(req.body?.title || "").trim();
    if (!playlistName || !title) return res.status(400).json({ error: "Missing playlistName or title" });
    const user = await addToPlaylist(phone, playlistName, title);
    res.json({ ok: true, playlists: user.playlists || {} });
}));

router.delete("/api/music/playlist", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const playlistName = String(req.body?.playlistName ?? req.query?.playlistName ?? "").trim();
    const title = String(req.body?.title ?? req.query?.title ?? "").trim();
    if (!playlistName || !title) return res.status(400).json({ error: "Missing playlistName or title" });
    const user = await removeSongFromPlaylist(phone, playlistName, title);
    res.json({ ok: true, playlists: user.playlists || {} });
}));

// Auto-Updating Spotify Top Hits
router.get("/api/music/top-hits", appMiddleware, asyncHandler(async (req, res) => {
    const data = await getSpotifyTopHitsTracks();
    res.json(data);
}));

router.post("/api/music/top-hits/refresh", appMiddleware, asyncHandler(async (req, res) => {
    const data = await refreshSpotifyTopHits(true);
    res.json({ ok: true, ...data });
}));

// AI DJ by Mood (shares DJ_MOODS & buildMoodSet with Phone Menu 6)
router.get("/api/music/dj", appMiddleware, (req, res) => {
    const moods = Object.entries(DJ_MOODS).map(([key, m]) => ({
        key,
        id: m.id,
        en: m.en,
        he: m.he
    }));
    res.json({ moods });
});

router.post("/api/music/dj", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    let key = String(req.body?.moodKey || "").trim();
    const keys = Object.keys(DJ_MOODS);
    if (key === "9" || key === "surprise" || !DJ_MOODS[key]) {
        key = keys[Math.floor(Math.random() * keys.length)];
    }
    const exclude = Array.isArray(req.body?.exclude) ? req.body.exclude.map(String).slice(0, 40) : [];
    const user = await getUser(phone);
    const songs = await buildMoodSet(key, exclude, user.settings?.model);
    const m = DJ_MOODS[key];
    res.json({
        moodKey: key,
        mood: { id: m.id, en: m.en, he: m.he },
        songs
    });
}));

// Audio YouTube Channels (shares subscriptions with Phone /youtube/menu)
function isAllowedYouTubeVideoUrl(raw) {
    if (!isSafeExternalUrl(raw)) return false;
    try {
        const host = new URL(raw).hostname.toLowerCase();
        return host === "youtube.com" || host === "www.youtube.com" || host === "m.youtube.com" || host === "youtu.be";
    } catch (_) {
        return false;
    }
}

router.get("/api/youtube/channels", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const channels = await getYouTubeChannels(phone);
    res.json({ channels });
}));

router.get("/api/youtube/search", appMiddleware, asyncHandler(async (req, res) => {
    const q = String(req.query?.q || "").trim();
    if (!q) return res.status(400).json({ error: "Missing search query" });
    const results = await searchYouTubeChannels(q);
    res.json({ query: q, results });
}));

router.post("/api/youtube/subscribe", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const channelId = String(req.body?.channelId || "").trim();
    const title = String(req.body?.title || "YouTube Channel").trim();
    if (!channelId) return res.status(400).json({ error: "Missing channelId" });
    const user = await addYouTubeChannel(phone, { channelId, title });
    res.json({ ok: true, channels: user?.youtube_channels || [] });
}));

router.delete("/api/youtube/subscribe", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const index = Number(req.body?.index ?? req.query?.index ?? -1);
    const user = await removeYouTubeChannel(phone, index);
    res.json({ ok: true, channels: user?.youtube_channels || [] });
}));

router.get("/api/youtube/videos", appMiddleware, asyncHandler(async (req, res) => {
    const channelId = String(req.query?.channelId || "").trim();
    if (!channelId) return res.status(400).json({ error: "Missing channelId" });
    const videos = await getYouTubeChannelVideos(channelId);
    res.json({ channelId, videos });
}));

router.post("/api/youtube/resolve", appMiddleware, asyncHandler(async (req, res) => {
    const phone = resolveTargetPhone(req);
    const rawUrl = String(req.body?.url || "").trim();
    const title = String(req.body?.title || "YouTube Audio").trim();
    if (!isAllowedYouTubeVideoUrl(rawUrl)) {
        return res.status(400).json({ error: "Only valid YouTube URLs are allowed" });
    }
    const audioUrl = await resolveYouTubeAudioStream(rawUrl);
    if (!audioUrl || !isSafeExternalUrl(audioUrl)) {
        return res.status(502).json({ error: "Could not resolve YouTube audio stream right now" });
    }
    await saveMusicHistory(phone, title);
    const token = issueProxyStreamToken(audioUrl);
    res.json({ ok: true, title, streamUrl: `/app/api/music/proxy-stream/${token}` });
}));

// Router-scoped JSON error handler (prevents leaking into Twilio TwiML error handler)
router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err?.type === "entity.too.large" || err?.status === 413) {
        return res.status(413).json({ error: "Uploaded file exceeds 25 MB limit" });
    }
    const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status >= 500) {
        console.error("[App] ❌ API Error:", err?.message || err);
    }
    res.status(status).json({ error: err?.message || "Server error" });
});

export default router;
