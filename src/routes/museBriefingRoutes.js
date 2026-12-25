// Authenticated admin API for the Muse briefing inbox and async Muse chat.
// Uses MUSE_BRIEFING_SECRET when set, otherwise the existing ADMIN_SECRET.
// Secrets are accepted only in the x-admin-secret header, never in a URL.
import crypto from "crypto";
import express from "express";
import { CONFIG } from "../config.js";
import { getUser, getVerifiedCallers, loadVerifiedCallers } from "../db.js";
import {
    addMuseBriefing,
    isMuseBriefingsEnabled,
    listMuseBriefings,
    removeMuseBriefing
} from "../services/museBriefings.js";
import {
    getMuseChatTask,
    isMuseChatEnabled,
    listMuseChatTasks,
    markMuseChatTaskAnswered,
    removeMuseChatTask
} from "../services/museChat.js";

const router = express.Router();

export function isMuseBriefingAdminRequest(req) {
    const expected = String(process.env.MUSE_BRIEFING_SECRET || "").trim() || CONFIG.ADMIN_SECRET;
    if (!expected) return false;
    const provided = String(req.headers["x-admin-secret"] || "");
    const providedHash = crypto.createHash("sha256").update(provided).digest();
    const expectedHash = crypto.createHash("sha256").update(expected).digest();
    return crypto.timingSafeEqual(providedHash, expectedHash);
}

function requireAdmin(req, res, next) {
    if (!isMuseBriefingAdminRequest(req)) {
        return res.status(401).json({ error: "Unauthorized" });
    }
    return next();
}

router.get("/admin/muse-briefings", requireAdmin, async (req, res) => {
    try {
        const briefings = await listMuseBriefings({
            includeDelivered: req.query.includeDelivered === "true",
            includeExpired: req.query.includeExpired === "true"
        });
        res.json({ enabled: isMuseBriefingsEnabled(), briefings });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.post("/admin/muse-briefings", requireAdmin, async (req, res) => {
    try {
        const result = await addMuseBriefing(req.body || {});
        res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

router.delete("/admin/muse-briefings/:id", requireAdmin, async (req, res) => {
    try {
        const removed = await removeMuseBriefing(req.params.id);
        if (!removed) return res.status(404).json({ error: "Briefing not found" });
        return res.json({ removed: true });
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
});

// Async Muse chat: messages Daniel leaves via menu 1 -> 7.
router.get("/admin/muse-chat/tasks", requireAdmin, async (req, res) => {
    try {
        const status = ["pending", "answered", "all"].includes(req.query.status)
            ? req.query.status
            : "pending";
        const tasks = await listMuseChatTasks({ status });
        res.json({ enabled: isMuseChatEnabled(), tasks });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.post("/admin/muse-chat/tasks/:id/reply", requireAdmin, async (req, res) => {
    try {
        const task = await getMuseChatTask(req.params.id);
        if (!task) return res.status(404).json({ error: "Muse chat task not found" });
        if (task.status === "answered") {
            return res.json({ task, duplicate: true });
        }

        const isHebrewReply = task.language === "he" && Boolean(req.body?.textHe || req.body?.text_he);
        const briefingResult = await addMuseBriefing({
            title: req.body?.title || (isHebrewReply ? "תשובה ממיוז" : "Reply from Muse"),
            text: req.body?.text,
            textHe: req.body?.textHe ?? req.body?.text_he,
            category: "general",
            priority: 8,
            dedupeKey: `muse-chat:${task.id}`,
            ttlHours: req.body?.ttlHours
        });
        const answered = await markMuseChatTaskAnswered(task.id, briefingResult.briefing.id);
        return res.status(201).json({ task: answered, briefing: briefingResult.briefing });
    } catch (error) {
        return res.status(400).json({ error: error.message });
    }
});

router.delete("/admin/muse-chat/tasks/:id", requireAdmin, async (req, res) => {
    try {
        const removed = await removeMuseChatTask(req.params.id);
        if (!removed) return res.status(404).json({ error: "Muse chat task not found" });
        return res.json({ removed: true });
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
});

// Read-only music history for Muse (Daniel approved this access).
router.get("/admin/muse-music-history", requireAdmin, async (req, res) => {
    try {
        let callers = getVerifiedCallers();
        if (!callers.length) callers = await loadVerifiedCallers();
        const users = [];
        for (const phone of callers) {
            const user = await getUser(phone);
            users.push({
                phoneLast4: String(phone).slice(-4),
                music_history: Array.isArray(user.music_history) ? user.music_history : [],
                likes: Array.isArray(user.likes) ? user.likes : [],
                playlists: user.playlists && typeof user.playlists === "object" ? user.playlists : {}
            });
        }
        res.json({ users });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

export default router;
