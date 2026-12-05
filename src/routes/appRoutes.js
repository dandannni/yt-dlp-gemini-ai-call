import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { CONFIG, normalizePhone } from "../config.js";
import {
    getDatabaseStatus,
    getUser,
    getVerifiedCallers,
    addVerifiedCaller,
    removeVerifiedCaller,
    isWhatsNewEnabled,
    setWhatsNewEnabled,
    setUserPinHash,
    clearChatHistory,
    deleteSavedChatByIdOrIndex,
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
    res.setHeader("Cache-Control", "private, max-age=300");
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
    res.json({
        status: "ok",
        version: "10.1.0",
        baseUrl: CONFIG.BASE_URL,
        ...getDatabaseStatus(),
        whatsNewEnabled: isWhatsNewEnabled(),
        callers: getVerifiedCallers(),
        ...summary,
        userSummary: {
            phone: targetPhone,
            language: user.settings?.language || "en",
            last_podcast: user.last_podcast || null,
            notesCount: Array.isArray(user.voice_notes) ? user.voice_notes.length : 0,
            savedChatsCount: Array.isArray(user.saved_chats) ? user.saved_chats.length : 0,
            chatTurnsCount: Array.isArray(user.chat_history) ? user.chat_history.length : 0,
            customPodcastsCount: Array.isArray(user.custom_podcasts) ? user.custom_podcasts.length : 0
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
    res.json({
        phone,
        chat_history: user.chat_history || [],
        saved_chats: user.saved_chats || []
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
