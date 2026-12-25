// ==============================================================================
// Async Muse Chat (local prototype)
// Menu 1 -> 7 lets Daniel leave a spoken message for Muse. Voice OS transcribes
// and stores it as a pending task; Muse outside the server reads it through the
// authenticated admin API and replies by creating a Muse briefing, which plays
// on a later call. Gemini is used only for transcription here, not as Muse.
// ==============================================================================
import crypto from "crypto";
import { getSystemConfig, setSystemConfig } from "../db.js";

export const MUSE_CHAT_CONFIG_ID = "muse_chat_tasks";

const MAX_TEXT_CHARS = 4000;
const MAX_STORED_TASKS = 100;

function cleanText(value, maxChars) {
    return String(value ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxChars)
        .trim();
}

function parseDate(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

export function normalizeMuseChatTaskInput(input = {}, now = new Date()) {
    const text = cleanText(input.text, MAX_TEXT_CHARS);
    if (!text) throw new Error("Muse chat message text is required");

    const createdAt = parseDate(now) || new Date();
    return {
        id: cleanText(input.id, 80) || crypto.randomUUID(),
        caller: cleanText(input.caller, 32),
        callSid: cleanText(input.callSid, 80),
        language: input.language === "he" ? "he" : "en",
        text,
        status: "pending",
        createdAt: createdAt.toISOString(),
        answeredAt: null,
        replyBriefingId: null
    };
}

function normalizeStoredTask(item) {
    if (!item || typeof item !== "object") return null;
    const text = cleanText(item.text, MAX_TEXT_CHARS);
    if (!text) return null;
    return {
        id: cleanText(item.id, 80) || crypto.randomUUID(),
        caller: cleanText(item.caller, 32),
        callSid: cleanText(item.callSid, 80),
        language: item.language === "he" ? "he" : "en",
        text,
        status: item.status === "answered" ? "answered" : "pending",
        createdAt: (parseDate(item.createdAt) || new Date(0)).toISOString(),
        answeredAt: parseDate(item.answeredAt)?.toISOString() || null,
        replyBriefingId: cleanText(item.replyBriefingId, 80) || null
    };
}

/** Injectable store, unit-testable without MongoDB or the local JSON database. */
export function createMuseChatStore({ load, save, now = () => new Date() } = {}) {
    if (typeof load !== "function" || typeof save !== "function") {
        throw new Error("Muse chat store requires load and save functions");
    }

    async function readAll() {
        const doc = await load();
        const items = Array.isArray(doc?.items) ? doc.items : [];
        return items.map(normalizeStoredTask).filter(Boolean);
    }

    async function writeAll(items) {
        const trimmed = [...items]
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            .slice(0, MAX_STORED_TASKS);
        await save({ items: trimmed });
        return trimmed;
    }

    return {
        async add(input) {
            const task = normalizeMuseChatTaskInput(input, parseDate(now()) || new Date());
            const items = await readAll();
            await writeAll([task, ...items]);
            return task;
        },

        async list({ status = "pending" } = {}) {
            const items = await readAll();
            return items
                .filter(item => status === "all" || item.status === status)
                .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        },

        async get(id) {
            const cleanId = cleanText(id, 80);
            return (await readAll()).find(item => item.id === cleanId) || null;
        },

        async markAnswered(id, replyBriefingId) {
            const cleanId = cleanText(id, 80);
            const items = await readAll();
            const existing = items.find(item => item.id === cleanId);
            if (!existing) return null;
            if (existing.status === "answered") return existing;

            const answered = {
                ...existing,
                status: "answered",
                answeredAt: (parseDate(now()) || new Date()).toISOString(),
                replyBriefingId: cleanText(replyBriefingId, 80) || null
            };
            await writeAll(items.map(item => item.id === cleanId ? answered : item));
            return answered;
        },

        async remove(id) {
            const cleanId = cleanText(id, 80);
            const items = await readAll();
            const remaining = items.filter(item => item.id !== cleanId);
            if (remaining.length === items.length) return false;
            await writeAll(remaining);
            return true;
        }
    };
}

const defaultStore = createMuseChatStore({
    load: () => getSystemConfig(MUSE_CHAT_CONFIG_ID, { items: [] }),
    save: ({ items }) => setSystemConfig(MUSE_CHAT_CONFIG_ID, { items })
});

export function isMuseChatEnabled() {
    return String(process.env.MUSE_CHAT_ENABLED || "true").toLowerCase() !== "false";
}

export function addMuseChatTask(input) {
    return defaultStore.add(input);
}

export function listMuseChatTasks(options) {
    return defaultStore.list(options);
}

export function getMuseChatTask(id) {
    return defaultStore.get(id);
}

export function markMuseChatTaskAnswered(id, replyBriefingId) {
    return defaultStore.markAnswered(id, replyBriefingId);
}

export function removeMuseChatTask(id) {
    return defaultStore.remove(id);
}
